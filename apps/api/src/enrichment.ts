// SPDX-License-Identifier: GPL-3.0-or-later
import { extractSemanticVector, type NodeStore, type NoteStore, type StructuredNoteMeta } from '@opendkg/db'
import type { NodeEnvelope } from '@opendkg/shared'

export type NoteEnricher = (
  note: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>,
  peers: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>[]
) => Promise<Partial<StructuredNoteMeta> | null>

const STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'always', 'among', 'another', 'because', 'before',
  'being', 'between', 'could', 'doing', 'during', 'every', 'first', 'from', 'have',
  'having', 'here', 'into', 'just', 'like', 'make', 'more', 'most', 'much', 'must',
  'never', 'note', 'only', 'other', 'should', 'since', 'some', 'such', 'than', 'that',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'under',
  'until', 'very', 'what', 'when', 'where', 'which', 'while', 'with', 'would', 'your'
])

function stripMarkdown(line: string): string {
  return line
    .replace(/^#+\s+/, '')
    .replace(/^[-*]\s+(\[[ xX]\]\s+)?/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .trim()
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !STOP_WORDS.has(word) && !/^\d+$/.test(word))
}

export function extractNoteStructure(
  note: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>,
  otherNotes: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>[]
): StructuredNoteMeta {
  const rawLines = note.body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  // Action items from markdown checkboxes or Action:/TODO: prefixes
  const actionItems: { text: string; done: boolean; assignee: string | null }[] = []
  for (const line of rawLines) {
    const check = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line)
    if (check) {
      const text = check[2]!.trim()
      const assigneeMatch = /@([a-zA-Z0-9_-]+)/.exec(text)
      actionItems.push({
        text,
        done: check[1]!.toLowerCase() === 'x',
        assignee: assigneeMatch ? assigneeMatch[1]! : null
      })
      continue
    }
    const todo = /^(?:todo|action):\s*(.+)$/i.exec(line)
    if (todo) {
      const text = todo[1]!.trim()
      const assigneeMatch = /@([a-zA-Z0-9_-]+)/.exec(text)
      actionItems.push({
        text,
        done: false,
        assignee: assigneeMatch ? assigneeMatch[1]! : null
      })
    }
  }

  // TL;DR from first prose sentence or title fallback
  const cleanLines = rawLines.map(stripMarkdown).filter(Boolean)
  const firstProse = cleanLines.join(' ').trim() || note.title.trim()
  const sentences = firstProse
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const tldrBase = sentences.slice(0, 2).join(' ')
  const tldr = tldrBase.length > 180 ? `${tldrBase.slice(0, 177)}...` : tldrBase

  // Key facts: atomic claims/decisions/bullets capped at 5
  const keyFacts: string[] = []
  for (const line of cleanLines) {
    if (keyFacts.length >= 5) break
    if (line.length < 8) continue
    if (!keyFacts.includes(line)) keyFacts.push(line.slice(0, 200))
  }

  // Auto-tags: hashtags, [[entities]], and top keyword frequencies (target 2-5)
  const tagCandidates: string[] = []
  const pushTag = (tag: string) => {
    const norm = tag.toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (norm.length >= 2 && !tagCandidates.includes(norm)) tagCandidates.push(norm)
  }

  for (const match of note.body.matchAll(/#([a-zA-Z][a-zA-Z0-9_-]{1,24})/g)) {
    pushTag(match[1]!)
  }
  for (const match of note.body.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]+)?\]\]/g)) {
    pushTag(match[1]!.split('/').pop() ?? match[1]!)
  }

  const freq = new Map<string, number>()
  for (const word of tokenize(`${note.title} ${note.body}`)) {
    freq.set(word, (freq.get(word) ?? 0) + 1)
  }
  const rankedWords = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  for (const [word] of rankedWords) {
    if (tagCandidates.length >= 5) break
    pushTag(word)
  }
  const autoTags = tagCandidates.slice(0, 5)

  // Related notes via shared tokens / manual tags
  const selfTokens = new Set([
    ...tokenize(`${note.title} ${note.body}`),
    ...(Array.isArray(note.meta.tags) ? (note.meta.tags as string[]).map((t) => t.toLowerCase()) : [])
  ])
  const scored: { id: string; score: number }[] = []
  for (const candidate of otherNotes) {
    if (candidate.id === note.id) continue
    const candTokens = new Set([
      ...tokenize(`${candidate.title} ${candidate.body}`),
      ...(Array.isArray(candidate.meta.tags) ? (candidate.meta.tags as string[]).map((t) => t.toLowerCase()) : [])
    ])
    let overlap = 0
    for (const tok of selfTokens) {
      if (candTokens.has(tok)) overlap += 1
    }
    if (overlap > 0) scored.push({ id: candidate.id, score: overlap })
  }
  scored.sort((a, b) => b.score - a.score)

  return {
    tldr,
    key_facts: keyFacts,
    action_items: actionItems,
    auto_tags: autoTags,
    related_note_ids: scored.slice(0, 3).map((item) => item.id),
    semantic_terms: extractSemanticVector(`${note.title} ${note.body}`, 16)
  }
}

export interface NoteEnrichmentWorker {
  enqueue(nodeId: string): void
  enrichNow(nodeId: string): Promise<StructuredNoteMeta | null>
  flush(): Promise<void>
}

async function fetchExternalEnrichment(
  note: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>,
  peers: Pick<NodeEnvelope, 'id' | 'title' | 'body' | 'meta'>[]
): Promise<Partial<StructuredNoteMeta> | null> {
  const endpoint = process.env.OPENDKG_ENRICH_URL?.trim()
  if (!endpoint) return null

  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
  const apiKey = process.env.OPENDKG_ENRICH_API_KEY?.trim()
  if (apiKey) headers.authorization = `Bearer ${apiKey}`

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        note: { id: note.id, title: note.title, body: note.body, meta: note.meta },
        peers: peers.slice(0, 20).map((p) => ({ id: p.id, title: p.title }))
      }),
      signal: AbortSignal.timeout(5_000)
    })
    if (!res.ok) return null
    const parsed = (await res.json()) as Partial<StructuredNoteMeta> | null
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function createNoteEnrichmentWorker(input: {
  store: NodeStore
  notes: NoteStore
  enricher?: NoteEnricher
}): NoteEnrichmentWorker {
  const pending = new Set<Promise<void>>()

  const enrichNow = async (nodeId: string): Promise<StructuredNoteMeta | null> => {
    const note = await input.store.get(nodeId)
    if (!note || note.type !== 'note' || note.deletedAt !== null) return null

    const existingProfile = await input.notes.getProfile(nodeId)
    const peers = await input.store.list({
      workspaceId: note.workspaceId,
      type: 'note',
      limit: 100
    })

    const baseline = extractNoteStructure(note, peers)
    let override: Partial<StructuredNoteMeta> | null = null
    try {
      if (input.enricher) {
        override = await input.enricher(note, peers)
      } else if (process.env.OPENDKG_ENRICH_URL) {
        override = await fetchExternalEnrichment(note, peers)
      }
    } catch {
      override = null
    }

    const structuredMeta: StructuredNoteMeta = {
      ...baseline,
      ...(override?.tldr ? { tldr: override.tldr } : {}),
      ...(Array.isArray(override?.key_facts) ? { key_facts: override.key_facts } : {}),
      ...(Array.isArray(override?.action_items) ? { action_items: override.action_items } : {}),
      ...(Array.isArray(override?.auto_tags) ? { auto_tags: override.auto_tags } : {}),
      ...(Array.isArray(override?.related_note_ids) ? { related_note_ids: override.related_note_ids } : {}),
      ...(override?.semantic_terms ? { semantic_terms: override.semantic_terms } : {})
    }
    const nextVerification =
      existingProfile?.verificationStatus === 'dkg_verified' ? 'dkg_verified' : 'indexed'

    // Never mutates nodes.body or nodes.version; persists only note_profiles metadata.
    await input.notes.upsertProfile({
      nodeId: note.id,
      workspaceId: note.workspaceId,
      verificationStatus: nextVerification,
      structuredMeta
    })

    return structuredMeta
  }

  const enqueue = (nodeId: string): void => {
    const job = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void enrichNow(nodeId)
          .catch(() => {
            // Non-blocking enrichment: failure must never reject node mutations.
          })
          .finally(() => {
            pending.delete(job)
            resolve()
          })
      })
    })
    pending.add(job)
  }

  const flush = async (): Promise<void> => {
    while (pending.size > 0) {
      await Promise.all([...pending])
    }
  }

  return { enqueue, enrichNow, flush }
}
