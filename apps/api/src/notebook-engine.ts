// SPDX-License-Identifier: GPL-3.0-or-later
import { chunkMarkdown, DKG_RDF_LITERAL_SAFE_MUTF8_BYTES, sha256Hex } from '@opendkg/core'
import type {
  ChunkInsertInput,
  NotebookCitation,
  NotebookSourceRow,
  SelectedSourceChunkRow
} from '@opendkg/db'

export const EMBEDDING_DIMS = 64

export type StudioArtifactKind = 'briefing' | 'architecture' | 'timeline' | 'mindmap'

export const STUDIO_ARTIFACT_KINDS: readonly StudioArtifactKind[] = [
  'briefing',
  'architecture',
  'timeline',
  'mindmap'
]

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'for', 'from', 'has', 'have',
  'how', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'the', 'this', 'that', 'to',
  'was', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'you'
])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length >= 2)
}

function queryTokens(text: string): string[] {
  const all = tokenize(text)
  const filtered = all.filter((token) => !STOP_WORDS.has(token))
  return filtered.length > 0 ? [...new Set(filtered)] : [...new Set(all)]
}

function fnv1a(input: string, seed = 2166136261): number {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Deterministic 64-dimensional L2-normalized local feature-hashed embedding. */
export function computeLocalEmbedding(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMS).fill(0)
  const tokens = tokenize(text)
  if (tokens.length === 0) return vec

  const project = (feature: string, weight: number): void => {
    const h1 = fnv1a(feature, 2166136261)
    const h2 = fnv1a(feature, 33554467)
    const idx = h1 % EMBEDDING_DIMS
    const sign = (h2 & 1) === 0 ? 1 : -1
    vec[idx] = (vec[idx] ?? 0) + sign * weight
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    project(tok, 1)
    if (i + 1 < tokens.length) {
      project(`${tok}_${tokens[i + 1]!}`, 0.5)
    }
  }

  let sqSum = 0
  for (const val of vec) sqSum += val * val
  const norm = Math.sqrt(sqSum)
  if (norm === 0) return vec
  return vec.map((val) => Number((val / norm).toFixed(6)))
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i += 1) {
    const av = a[i]!
    const bv = b[i]!
    dot += av * bv
    normA += av * av
    normB += bv * bv
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

interface MarkdownSection {
  headingPath: string
  body: string
}

function splitMarkdownSections(markdown: string): MarkdownSection[] {
  const lines = markdown.split(/\r?\n/)
  const stack: { level: number; text: string }[] = []
  const sections: MarkdownSection[] = []
  let currentPath = ''
  let buffer: string[] = []
  let inFence = false

  const flush = (): void => {
    const body = buffer.join('\n').trim()
    buffer = []
    if (body.length > 0) {
      sections.push({ headingPath: currentPath, body })
    }
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      buffer.push(line)
      continue
    }

    if (!inFence) {
      const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed)
      if (match) {
        flush()
        const level = match[1]!.length
        const headingText = match[2]!.trim()
        while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
          stack.pop()
        }
        stack.push({ level, text: headingText })
        currentPath = stack.map((h) => h.text).join(' > ')
        buffer.push(line)
        continue
      }
    }

    buffer.push(line)
  }

  flush()

  // Drop heading-only sections when subsequent child sections exist under that heading prefix,
  // unless keeping them is necessary so no content is lost.
  const compacted: MarkdownSection[] = []
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i]!
    const next = sections[i + 1]
    const onlyHeading = /^#{1,6}\s+.+$/.test(sec.body)
    if (
      onlyHeading &&
      next &&
      sec.headingPath.length > 0 &&
      next.headingPath.startsWith(`${sec.headingPath} > `)
    ) {
      continue
    }
    compacted.push(sec)
  }

  return compacted
}

function splitParagraphGroups(text: string, maxChunkChars: number): string[] {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)
  if (blocks.length === 0) return []

  const groups: string[] = []
  let current = ''

  for (const block of blocks) {
    const candidate = current ? `${current}\n\n${block}` : block
    if (current && candidate.length > maxChunkChars) {
      groups.push(current)
      current = block
    } else {
      current = candidate
    }
  }
  if (current) groups.push(current)
  return groups
}

/**
 * Split Markdown into heading-aware, paragraph-aligned chunks within the DKG
 * RDF literal byte ceiling, attaching SHA-256 content hashes and 64-dim local embeddings.
 */
export function chunkSourceMarkdown(
  markdown: string,
  options: { maxChunkChars?: number; budgetBytes?: number } = {}
): ChunkInsertInput[] {
  if (markdown.trim().length === 0) return []

  const maxChunkChars = options.maxChunkChars ?? 1200
  const budgetBytes = Math.min(options.budgetBytes ?? 48 * 1024, DKG_RDF_LITERAL_SAFE_MUTF8_BYTES)
  const sections = splitMarkdownSections(markdown)
  const result: ChunkInsertInput[] = []

  for (const section of sections) {
    const groups = splitParagraphGroups(section.body, maxChunkChars)
    for (const group of groups) {
      const literalParts = chunkMarkdown(group, budgetBytes)
      for (const part of literalParts) {
        const content = part.text.trim()
        if (!content) continue
        const embeddingInput = section.headingPath ? `${section.headingPath}\n${content}` : content
        result.push({
          chunkIndex: result.length,
          headingPath: section.headingPath,
          content,
          contentHash: sha256Hex(content),
          embedding: computeLocalEmbedding(embeddingInput)
        })
      }
    }
  }

  return result
}

function cleanLineForQuote(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractBestQuote(content: string, terms: string[], maxLen = 180): string {
  const candidates = content
    .split(/\r?\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').trim())
    .filter((s) => s.length > 0)

  let best = candidates[0] ?? cleanLineForQuote(content)
  let bestHits = -1
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase()
    let hits = 0
    for (const term of terms) {
      if (lower.includes(term)) hits += 1
    }
    if (hits > bestHits) {
      bestHits = hits
      best = candidate
    }
  }

  if (best.length <= maxLen) return best
  return `${best.slice(0, maxLen - 3).trimEnd()}...`
}

export interface SynthesizeGroundedInput {
  question: string
  selectedChunks: SelectedSourceChunkRow[]
  linkedNotes?: Array<{ id?: string; title: string; body: string }>
}

export interface SynthesizeGroundedResult {
  answer: string
  citations: NotebookCitation[]
}

/**
 * Synthesize an answer strictly grounded in `selectedChunks` using hybrid
 * lexical + 64-dim cosine similarity ranking, emitting clickable [1], [2] citations.
 */
export function synthesizeGroundedAnswer(input: SynthesizeGroundedInput): SynthesizeGroundedResult {
  const { question, selectedChunks, linkedNotes = [] } = input
  if (selectedChunks.length === 0) {
    return {
      answer: 'No sources are selected. Toggle at least one source in the left drawer to ground an answer.',
      citations: []
    }
  }

  const terms = queryTokens(question)
  const qEmb = computeLocalEmbedding(question)
  const normalizedQ = question.trim().toLowerCase()

  const scored = selectedChunks.map((chunk) => {
    const cos = Math.max(0, cosineSimilarity(qEmb, chunk.embedding))
    const haystack = `${chunk.sourceTitle} ${chunk.headingPath} ${chunk.content}`.toLowerCase()
    let hits = 0
    for (const term of terms) {
      if (haystack.includes(term)) hits += 1
    }
    const lexical = terms.length > 0 ? hits / terms.length : 0
    const phraseBoost = normalizedQ.length >= 4 && haystack.includes(normalizedQ) ? 0.25 : 0
    const score = 0.55 * lexical + 0.45 * cos + phraseBoost
    return { chunk, score, hits }
  })

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.chunk.chunkIndex - b.chunk.chunkIndex ||
      a.chunk.sourceId.localeCompare(b.chunk.sourceId)
  )

  const strongMatches = scored.filter((item) => item.hits > 0 || item.score > 0.08)
  const picked = (strongMatches.length > 0 ? strongMatches : scored).slice(0, 4)

  const citations: NotebookCitation[] = picked.map((item, idx) => ({
    marker: idx + 1,
    sourceId: item.chunk.sourceId,
    chunkId: item.chunk.id,
    headingPath: item.chunk.headingPath,
    sourceTitle: item.chunk.sourceTitle,
    quote: extractBestQuote(item.chunk.content, terms, 180)
  }))

  const header = `Grounded synthesis across ${citations.length} cited passage(s):`
  const points = citations.map((cit) => {
    const section = cit.headingPath ? ` (${cit.headingPath})` : ''
    return `- ${cit.quote} [${cit.marker}] — ${cit.sourceTitle}${section}`
  })

  const noteMatches = linkedNotes
    .filter((note) => {
      const hay = `${note.title} ${note.body}`.toLowerCase()
      return terms.some((term) => hay.includes(term))
    })
    .slice(0, 2)

  const lines = [header, '', ...points]
  if (noteMatches.length > 0) {
    lines.push('', `Related notebook notes: ${noteMatches.map((n) => n.title).join(', ')}.`)
  }

  return {
    answer: lines.join('\n'),
    citations
  }
}

export interface GenerateStudioInput {
  kind: StudioArtifactKind
  selectedSources: NotebookSourceRow[]
  selectedChunks: SelectedSourceChunkRow[]
}

export interface StudioArtifactResult {
  kind: StudioArtifactKind
  title: string
  body: string
  citations: NotebookCitation[]
}

const STUDIO_TITLES: Record<StudioArtifactKind, string> = {
  briefing: 'Briefing Doc',
  architecture: 'Architecture Spec',
  timeline: 'Timeline',
  mindmap: 'Mind Map'
}

function pickRepresentativeChunks(
  selectedSources: NotebookSourceRow[],
  selectedChunks: SelectedSourceChunkRow[],
  maxChunks = 8
): SelectedSourceChunkRow[] {
  const picked: SelectedSourceChunkRow[] = []
  const seenIds = new Set<string>()

  // First ensure at least one chunk per selected source
  for (const src of selectedSources) {
    const first = selectedChunks.find((c) => c.sourceId === src.id)
    if (first && !seenIds.has(first.id)) {
      picked.push(first)
      seenIds.add(first.id)
    }
  }

  for (const chunk of selectedChunks) {
    if (picked.length >= maxChunks) break
    if (!seenIds.has(chunk.id)) {
      picked.push(chunk)
      seenIds.add(chunk.id)
    }
  }

  return picked.slice(0, maxChunks)
}

export function generateStudioArtifact(input: GenerateStudioInput): StudioArtifactResult {
  const { kind, selectedSources, selectedChunks } = input
  const title = STUDIO_TITLES[kind]

  if (selectedSources.length === 0 || selectedChunks.length === 0) {
    return {
      kind,
      title,
      body: `${title} could not be generated because no sources are selected. Select one or more sources first.`,
      citations: []
    }
  }

  const representative = pickRepresentativeChunks(selectedSources, selectedChunks)
  const citations: NotebookCitation[] = representative.map((chunk, idx) => ({
    marker: idx + 1,
    sourceId: chunk.sourceId,
    chunkId: chunk.id,
    headingPath: chunk.headingPath,
    sourceTitle: chunk.sourceTitle,
    quote: extractBestQuote(chunk.content, [], 160)
  }))

  if (kind === 'briefing') {
    const lines = [
      `# ${title}`,
      '',
      `Synthesized from ${selectedSources.length} selected source(s).`,
      '',
      '## Key Takeaways',
      ...citations.map((cit) => `- **${cit.sourceTitle}**${cit.headingPath ? ` (${cit.headingPath})` : ''}: ${cit.quote} [${cit.marker}]`)
    ]
    return { kind, title, body: lines.join('\n'), citations }
  }

  if (kind === 'architecture') {
    const sections = new Map<string, NotebookCitation[]>()
    for (const cit of citations) {
      const key = cit.headingPath || cit.sourceTitle
      const list = sections.get(key) ?? []
      list.push(cit)
      sections.set(key, list)
    }
    const lines = [`# ${title}`, '', '## System Overview & Contracts']
    for (const [sectionName, items] of sections.entries()) {
      lines.push('', `### ${sectionName}`)
      for (const item of items) {
        lines.push(`- ${item.quote} [${item.marker}]`)
      }
    }
    return { kind, title, body: lines.join('\n'), citations }
  }

  if (kind === 'timeline') {
    const lines = [`# ${title}`, '', '## Milestones & Sequence']
    citations.forEach((cit, index) => {
      const dateMatch = /\b(20\d{2}-\d{2}-\d{2}|v\d+\.\d+(?:\.\d+)?|phase\s+\d+|step\s+\d+)\b/i.exec(cit.quote)
      const label = dateMatch ? dateMatch[1]! : `Step ${index + 1}`
      lines.push(`- **${label}** — ${cit.sourceTitle}: ${cit.quote} [${cit.marker}]`)
    })
    return { kind, title, body: lines.join('\n'), citations }
  }

  // mindmap
  const bySource = new Map<string, NotebookCitation[]>()
  for (const cit of citations) {
    const list = bySource.get(cit.sourceTitle) ?? []
    list.push(cit)
    bySource.set(cit.sourceTitle, list)
  }
  const lines = [`# ${title}`, '', '- Notebook Synthesis']
  for (const [sourceTitle, items] of bySource.entries()) {
    lines.push(`  - ${sourceTitle}`)
    for (const item of items) {
      const branch = item.headingPath ? `${item.headingPath}: ` : ''
      lines.push(`    - ${branch}${item.quote} [${item.marker}]`)
    }
  }
  return { kind, title, body: lines.join('\n'), citations }
}
