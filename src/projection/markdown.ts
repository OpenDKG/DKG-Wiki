import type { DkgQuad } from '../adapters/dkg/client.js'
import { parseRdfTermValue, RDF_TYPE, WJD_NS, XSD_NS } from '../adapters/dkg/quads.js'
import { chunkMarkdown } from '../canonical/chunker.js'
import { computeContentHash } from '../domain/revisions/envelope.js'
import { sanitizeMountSlug, type MountCategory } from '../domain/workspaces/mount.js'

export type ProjectedKind = 'plan' | 'handoff' | 'decision' | 'orchestration' | 'generic'
export type ProjectedLayer = 'wm' | 'swm' | 'archived-in-wiki'
export type ProjectedStatus = 'draft' | 'active' | 'completed' | 'archived'

export interface SimpleQuad {
  subject: string
  predicate: string
  object: string
}

export interface ProvenanceHeader {
  contextGraphId: string
  subGraph: string
  kaName: string
  kind: ProjectedKind
  layer: ProjectedLayer
  status: ProjectedStatus
  lastSwmSeenAt?: string
  contentHash: string
}

const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label'
const SCHEMA_DATE = 'http://schema.org/dateCreated'
const SCHEMA_DESC = 'http://schema.org/description'
const SCHEMA_HTTPS_DESC = 'https://schema.org/description'
const SCHEMA_HTTPS_NAME = 'https://schema.org/name'

const PROVENANCE_RE = /^<!--\s*wikijs-dkg:v1\s+(\{[^\n]*?\})\s*-->\r?\n?/
const BANNER_RE = /^>\s*\*\*DKG Memory:\*\*[^\r\n]*\r?\n(?:\r?\n)?/

function isTypePredicate(predicate: string): boolean {
  return predicate === RDF_TYPE || predicate === 'rdf:type' || predicate === 'a'
}

function isLabelPredicate(predicate: string): boolean {
  return (
    predicate === RDFS_LABEL ||
    predicate === 'rdfs:label' ||
    predicate === SCHEMA_HTTPS_NAME ||
    predicate === 'schema:name'
  )
}

function isDescriptionPredicate(predicate: string): boolean {
  return (
    predicate === SCHEMA_DESC ||
    predicate === SCHEMA_HTTPS_DESC ||
    predicate === 'schema:description'
  )
}

function predicateShortName(predicate: string): string {
  const hash = predicate.lastIndexOf('#')
  if (hash >= 0 && hash < predicate.length - 1) return predicate.slice(hash + 1)
  const slash = predicate.lastIndexOf('/')
  if (slash >= 0 && slash < predicate.length - 1) return predicate.slice(slash + 1)
  const colon = predicate.lastIndexOf(':')
  if (colon >= 0 && colon < predicate.length - 1) return predicate.slice(colon + 1)
  return predicate
}

function valuesFor(quads: readonly SimpleQuad[], match: (predicate: string) => boolean): string[] {
  const values: string[] = []
  for (const quad of quads) {
    if (match(quad.predicate)) {
      const value = parseRdfTermValue(quad.object).trim()
      if (value !== '') values.push(value)
    }
  }
  return values
}

function firstValue(quads: readonly SimpleQuad[], ...names: string[]): string | undefined {
  const set = new Set(names)
  return valuesFor(quads, (p) => set.has(p) || set.has(predicateShortName(p)))[0]
}

function allValues(quads: readonly SimpleQuad[], ...names: string[]): string[] {
  const set = new Set(names)
  return valuesFor(quads, (p) => set.has(p) || set.has(predicateShortName(p)))
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function slugTitleFallback(kaName: string): string {
  return kaName.replace(/[-_]+/g, ' ').trim() || 'Untitled DKG Asset'
}

/** Detect the high-level collaboration artifact kind from RDF quads and optional folder hint. */
export function detectAssetKind(
  quads: readonly SimpleQuad[],
  categoryHint?: MountCategory
): ProjectedKind {
  const types = valuesFor(quads, isTypePredicate)
  const subjects = quads.map((q) => q.subject)
  const predicates = quads.map((q) => q.predicate)

  const hasCodeQueue = [...types, ...subjects, ...predicates].some((value) =>
    value.includes('ns/code-queue#')
  )
  if (hasCodeQueue || categoryHint === 'orchestration') return 'orchestration'

  const isHandoff =
    types.some(
      (t) =>
        t === 'urn:dkg:coding:SessionHandoff' ||
        t === 'urn:tracabot:SessionArtifact' ||
        t.startsWith('urn:opendkg:handoff:') ||
        t.startsWith('urn:pharmasoins:session:')
    ) ||
    subjects.some(
      (s) =>
        s.startsWith('urn:dkg:coding:session:') ||
        s.startsWith('urn:opendkg:handoff:') ||
        s.startsWith('urn:tracabot:session:') ||
        s.startsWith('urn:pharmasoins:session:')
    ) ||
    categoryHint === 'handoffs'
  if (isHandoff) return 'handoff'

  if (types.includes(`${WJD_NS}DevPlan`) || categoryHint === 'plans') return 'plan'
  if (types.includes(`${WJD_NS}Decision`) || categoryHint === 'decisions') return 'decision'

  const declaredCategory = firstValue(quads, `${WJD_NS}category`)
  if (declaredCategory === 'plans') return 'plan'
  if (declaredCategory === 'handoffs') return 'handoff'
  if (declaredCategory === 'decisions') return 'decision'

  return 'generic'
}

export function categoryForKind(kind: ProjectedKind, layer: ProjectedLayer): MountCategory {
  if (layer === 'wm') return 'drafts'
  if (kind === 'orchestration') return 'orchestration'
  if (kind === 'handoff') return 'handoffs'
  if (kind === 'decision') return 'decisions'
  return 'plans'
}

/** Remove the machine-managed provenance comment and status banner from Markdown. */
export function stripProvenanceHeader(markdown: string): string {
  let body = markdown.replace(/^\uFEFF/, '')
  body = body.replace(PROVENANCE_RE, '')
  body = body.replace(BANNER_RE, '')
  return body.replace(/^(?:\r?\n)+/, '').trimEnd()
}

/** Extract the structured provenance header if present at the top of a Wiki.js page. */
export function parseProvenanceHeader(markdown: string): ProvenanceHeader | undefined {
  const match = PROVENANCE_RE.exec(markdown.replace(/^\uFEFF/, ''))
  if (!match?.[1]) return undefined
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>
    if (
      typeof parsed.contextGraphId !== 'string' ||
      typeof parsed.subGraph !== 'string' ||
      typeof parsed.kaName !== 'string' ||
      typeof parsed.kind !== 'string' ||
      typeof parsed.layer !== 'string' ||
      typeof parsed.status !== 'string' ||
      typeof parsed.contentHash !== 'string'
    ) {
      return undefined
    }
    return {
      contextGraphId: parsed.contextGraphId,
      subGraph: parsed.subGraph,
      kaName: parsed.kaName,
      kind: parsed.kind as ProjectedKind,
      layer: parsed.layer as ProjectedLayer,
      status: parsed.status as ProjectedStatus,
      contentHash: parsed.contentHash,
      ...(typeof parsed.lastSwmSeenAt === 'string'
        ? { lastSwmSeenAt: parsed.lastSwmSeenAt }
        : {})
    }
  } catch {
    return undefined
  }
}

/** Infer lifecycle status (`draft | active | completed | archived`) from Markdown or publishState. */
export function parseMarkdownStatus(
  markdown: string,
  publishState?: string
): ProjectedStatus {
  if (publishState === 'draft') return 'draft'
  const stripped = stripProvenanceHeader(markdown)
  const statusMatch = /^\s*(?:[-*]\s*)?\*{0,2}status:?\*{0,2}\s*(draft|active|completed|archived)\b/im.exec(
    stripped
  )
  if (statusMatch?.[1]) {
    return statusMatch[1].toLowerCase() as ProjectedStatus
  }
  const tagMatch = /\[status:\s*(draft|active|completed|archived)\]/i.exec(stripped)
  if (tagMatch?.[1]) {
    return tagMatch[1].toLowerCase() as ProjectedStatus
  }
  const header = parseProvenanceHeader(markdown)
  if (header && header.status !== 'draft') return header.status
  return 'active'
}

function formatBanner(header: ProvenanceHeader): string {
  const layerLabel =
    header.layer === 'wm'
      ? 'Working Memory (draft — publish or move out of drafts/ to share with team)'
      : header.layer === 'swm'
        ? `Shared Working Memory (${header.status})`
        : 'Archived in Wiki.js (SWM expired — durable copy preserved)'
  const seen = header.lastSwmSeenAt ? ` | Last SWM sync: \`${header.lastSwmSeenAt}\`` : ''
  return (
    `> **DKG Memory:** ${layerLabel} | Graph: \`${header.contextGraphId}\` | ` +
    `Subgraph: \`${header.subGraph}\` | Asset: \`${header.kaName}\`${seen}`
  )
}

export function attachProvenanceHeader(bodyMarkdown: string, header: ProvenanceHeader): string {
  const cleanBody = stripProvenanceHeader(bodyMarkdown).trimEnd()
  const serialized = JSON.stringify(header)
  return `<!-- wikijs-dkg:v1 ${serialized} -->\n${formatBanner(header)}\n\n${cleanBody}\n`
}

function extractBodyChunks(quads: readonly SimpleQuad[]): string | undefined {
  const chunkBodies = new Map<string, string>()
  const chunkIndices = new Map<string, number>()

  for (const quad of quads) {
    if (quad.predicate === `${WJD_NS}body`) {
      chunkBodies.set(quad.subject, parseRdfTermValue(quad.object))
    } else if (quad.predicate === `${WJD_NS}index`) {
      const parsed = Number.parseInt(parseRdfTermValue(quad.object), 10)
      if (Number.isFinite(parsed)) chunkIndices.set(quad.subject, parsed)
    }
  }
  if (chunkBodies.size === 0) return undefined

  const ordered = [...chunkBodies.entries()].sort((left, right) => {
    const idxLeft = chunkIndices.get(left[0]) ?? 0
    const idxRight = chunkIndices.get(right[0]) ?? 0
    if (idxLeft !== idxRight) return idxLeft - idxRight
    return left[0].localeCompare(right[0])
  })
  return ordered.map((entry) => entry[1]).join('')
}

function renderSection(heading: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return []
  return [`## ${heading}`, '', ...lines, '']
}

function renderHandoffBody(title: string, quads: readonly SimpleQuad[]): string {
  const lines: string[] = [`# ${title}`, '']
  const date = firstValue(quads, SCHEMA_DATE, 'schema:dateCreated')
  const agent = firstValue(quads, 'agent')
  const commit = firstValue(quads, 'headCommit')
  const workspace = firstValue(quads, 'workspace')
  const verdict = firstValue(quads, 'reviewVerdict')

  const meta: string[] = []
  if (date) meta.push(`- **Date:** ${date}`)
  if (agent) meta.push(`- **Agent:** ${agent}`)
  if (commit) meta.push(`- **Head Commit:** \`${commit}\``)
  if (workspace) meta.push(`- **Workspace:** \`${workspace}\``)
  if (verdict) meta.push(`- **Review Verdict:** ${verdict}`)
  if (meta.length > 0) lines.push(...meta, '')

  const desc = valuesFor(quads, isDescriptionPredicate)
  lines.push(...renderSection('Summary', desc))
  lines.push(...renderSection('Goal', allValues(quads, 'goal').map((v) => `- ${v}`)))
  lines.push(...renderSection('Decisions', allValues(quads, 'decision').map((v) => `- ${v}`)))
  lines.push(
    ...renderSection(
      'Changed Files',
      allValues(quads, 'changedFile').map((v) => `- \`${v}\``)
    )
  )
  lines.push(
    ...renderSection('Verification', allValues(quads, 'verification').map((v) => `- ${v}`))
  )
  lines.push(
    ...renderSection(
      'Blockers & Risks',
      allValues(quads, 'blocker', 'externalBlocker', 'risk').map((v) => `- ${v}`)
    )
  )
  lines.push(
    ...renderSection('Next Actions', allValues(quads, 'nextAction', 'followUp').map((v) => `- ${v}`))
  )
  return lines.join('\n').trimEnd()
}

function renderPlanBody(
  title: string,
  status: ProjectedStatus,
  quads: readonly SimpleQuad[]
): string {
  const lines: string[] = [`# ${title}`, '', `- **Status:** ${status}`, '']
  const goal = allValues(quads, 'goal')
  const desc = valuesFor(quads, isDescriptionPredicate)
  const decisions = allValues(quads, 'decision', 'milestone')
  const links = allValues(quads, 'link', 'subjectOf', 'codeRepository')

  lines.push(...renderSection('Goal', goal.length > 0 ? goal.map((v) => `- ${v}`) : []))
  lines.push(...renderSection('Scope & Description', desc))
  lines.push(...renderSection('Milestones & Notes', decisions.map((v) => `- ${v}`)))
  lines.push(...renderSection('Linked Sources', links.map((v) => `- ${v}`)))
  return lines.join('\n').trimEnd()
}

function renderDecisionBody(
  title: string,
  status: ProjectedStatus,
  quads: readonly SimpleQuad[]
): string {
  const lines: string[] = [`# ${title}`, '', `- **Status:** ${status}`, '']
  const desc = valuesFor(quads, isDescriptionPredicate)
  const decisions = allValues(quads, 'decision')
  const rationale = allValues(quads, 'rationale', 'note')

  lines.push(...renderSection('Context', desc))
  lines.push(...renderSection('Decision', decisions.map((v) => `- ${v}`)))
  lines.push(...renderSection('Rationale', rationale.map((v) => `- ${v}`)))
  return lines.join('\n').trimEnd()
}

function renderGenericBody(title: string, quads: readonly SimpleQuad[]): string {
  const lines: string[] = [`# ${title}`, '']
  const desc = valuesFor(quads, isDescriptionPredicate)
  if (desc.length > 0) lines.push(...desc, '')
  const types = valuesFor(quads, isTypePredicate)
  if (types.length > 0) lines.push(`- **Type:** ${types.map((t) => `\`${t}\``).join(', ')}`, '')

  const rows = quads
    .filter((q) => !isTypePredicate(q.predicate) && !isLabelPredicate(q.predicate))
    .map((q) => `| ${escapeCell(predicateShortName(q.predicate))} | ${escapeCell(parseRdfTermValue(q.object))} |`)

  if (rows.length > 0) {
    lines.push('## Properties', '', '| Property | Value |', '| --- | --- |', ...rows)
  }
  return lines.join('\n').trimEnd()
}

/** Render a DKG Knowledge Asset's quads into human-readable Wiki.js Markdown with provenance. */
export function renderAssetMarkdown(input: {
  contextGraphId: string
  graphSlug: string
  subGraph: string
  kaName: string
  layer: ProjectedLayer
  quads: readonly SimpleQuad[]
  categoryHint?: MountCategory
  status?: ProjectedStatus
  lastSwmSeenAt?: string
}): {
  title: string
  description: string
  markdown: string
  contentHash: string
  kind: ProjectedKind
  status: ProjectedStatus
  slug: string
} {
  const kind = detectAssetKind(input.quads, input.categoryHint)
  const label = valuesFor(input.quads, isLabelPredicate)[0]
  const declaredStatus = firstValue(input.quads, `${WJD_NS}status`)
  const status: ProjectedStatus =
    input.status ??
    (input.layer === 'wm'
      ? 'draft'
      : declaredStatus === 'completed' ||
          declaredStatus === 'archived' ||
          declaredStatus === 'active'
        ? declaredStatus
        : input.layer === 'archived-in-wiki'
          ? 'archived'
          : 'active')

  const chunkBody = extractBodyChunks(input.quads)
  let body: string
  if (chunkBody !== undefined) {
    body = stripProvenanceHeader(chunkBody).trimEnd()
  } else if (kind === 'handoff') {
    body = renderHandoffBody(label ?? slugTitleFallback(input.kaName), input.quads)
  } else if (kind === 'plan') {
    body = renderPlanBody(label ?? slugTitleFallback(input.kaName), status, input.quads)
  } else if (kind === 'decision') {
    body = renderDecisionBody(label ?? slugTitleFallback(input.kaName), status, input.quads)
  } else {
    body = renderGenericBody(label ?? slugTitleFallback(input.kaName), input.quads)
  }

  const headingMatch = /^#\s+(.+)$/m.exec(body)
  const title = label ?? headingMatch?.[1]?.trim() ?? slugTitleFallback(input.kaName)
  const description =
    valuesFor(input.quads, isDescriptionPredicate)[0] ??
    `DKG ${kind} asset ${input.kaName} in ${input.subGraph}`
  const contentHash = computeContentHash(stripProvenanceHeader(body))

  const header: ProvenanceHeader = {
    contextGraphId: input.contextGraphId,
    subGraph: input.subGraph,
    kaName: input.kaName,
    kind,
    layer: input.layer,
    status,
    contentHash,
    ...(input.lastSwmSeenAt === undefined ? {} : { lastSwmSeenAt: input.lastSwmSeenAt })
  }

  return {
    title,
    description,
    markdown: attachProvenanceHeader(body, header),
    contentHash,
    kind,
    status,
    slug: sanitizeMountSlug(input.kaName)
  }
}

export interface OrchestrationBoardItem {
  subject: string
  type: string
  status?: string
  owner?: string
  summary?: string
  updatedAt?: string
}

/** Render a read-only Markdown orchestration board for a subgraph's tasks/results/reviews. */
export function renderOrchestrationBoard(input: {
  contextGraphId: string
  graphSlug: string
  subGraph: string
  items: readonly OrchestrationBoardItem[]
  generatedAt: string
}): { title: string; markdown: string; contentHash: string } {
  const title = `${input.subGraph} — Orchestration Board`
  const sorted = [...input.items].sort((a, b) => a.subject.localeCompare(b.subject))

  const lines: string[] = [
    `> **Read-only DKG Orchestration Board:** Generated from Shared Working Memory for \`${input.contextGraphId}/${input.subGraph}\`. Do not edit here; update via the DKG coordination queue.`,
    '',
    `# ${title}`,
    '',
    `Updated: \`${input.generatedAt}\` | Items: **${sorted.length}**`,
    ''
  ]

  if (sorted.length === 0) {
    lines.push('_No active orchestration tasks, results, or reviews found in SWM._')
  } else {
    lines.push('| Type | Subject | Status | Owner | Summary |', '| --- | --- | --- | --- | --- |')
    for (const item of sorted) {
      lines.push(
        `| ${escapeCell(item.type)} | \`${escapeCell(item.subject)}\` | ${escapeCell(
          item.status ?? 'unknown'
        )} | ${escapeCell(item.owner ?? '-')} | ${escapeCell(item.summary ?? '')} |`
      )
    }
  }

  const markdown = `${lines.join('\n')}\n`
  return {
    title,
    markdown,
    contentHash: computeContentHash(markdown)
  }
}

export interface GraphIndexSubgraphSummary {
  name: string
  drafts: number
  activeSwm: number
  archived: number
  orchestrationItems: number
}

/** Render `/dkg/<graphSlug>/_index` showing mounted subgraphs and durability counts. */
export function renderGraphIndex(input: {
  contextGraphId: string
  graphSlug: string
  subgraphs: readonly GraphIndexSubgraphSummary[]
  updatedAt: string
}): { title: string; markdown: string; contentHash: string } {
  const title = `DKG Context Graph: ${input.graphSlug}`
  const sorted = [...input.subgraphs].sort((a, b) => a.name.localeCompare(b.name))

  const lines: string[] = [
    `# ${title}`,
    '',
    `- **Context Graph ID:** \`${input.contextGraphId}\``,
    `- **Last Synced:** \`${input.updatedAt}\``,
    '',
    '## Mounted Subgraphs',
    '',
    '| Subgraph | WM Drafts | Active SWM | Archived in Wiki | Orchestration Items |',
    '| --- | ---: | ---: | ---: | ---: |'
  ]

  if (sorted.length === 0) {
    lines.push('| _(none)_ | 0 | 0 | 0 | 0 |')
  } else {
    for (const sg of sorted) {
      lines.push(
        `| \`${escapeCell(sg.name)}\` | ${sg.drafts} | ${sg.activeSwm} | ${sg.archived} | ${sg.orchestrationItems} |`
      )
    }
  }

  lines.push(
    '',
    '## Folder Convention',
    '',
    '- `drafts/` — Personal/agent Working Memory drafts. Publish or move to `plans/`, `handoffs/`, or `decisions/` to share into team SWM.',
    '- `plans/` — Active & archived development plans (auto-refreshed in SWM while `status: active`).',
    '- `handoffs/` — Session handoffs and continuity checkpoints.',
    '- `decisions/` — Team decisions and ADRs.',
    '- `orchestration/` — Read-only coordination boards generated from DKG SWM.'
  )

  const markdown = `${lines.join('\n')}\n`
  return {
    title,
    markdown,
    contentHash: computeContentHash(markdown)
  }
}

function docTypeForCategory(category: MountCategory): string {
  if (category === 'plans') return `${WJD_NS}DevPlan`
  if (category === 'handoffs') return 'urn:dkg:coding:SessionHandoff'
  if (category === 'decisions') return `${WJD_NS}Decision`
  return `${WJD_NS}Document`
}

/** Convert human/agent Wiki.js Markdown into deterministic RDF quads safe under the 60 KB cap. */
export function markdownToQuads(input: {
  contextGraphId: string
  graphSlug: string
  subGraphName: string
  kaName: string
  category: MountCategory
  title: string
  markdown: string
  status: ProjectedStatus
  updatedAt: string
  authorIdentity: string
  chunkBudgetBytes?: number
}): DkgQuad[] {
  const cleanBody = stripProvenanceHeader(input.markdown)
  const contentHash = computeContentHash(cleanBody)
  const chunks = chunkMarkdown(cleanBody, input.chunkBudgetBytes ?? 48 * 1024)
  const docUri = `urn:wjd:doc:${input.graphSlug}:${input.subGraphName}:${input.kaName}`

  const quads: DkgQuad[] = [
    { subject: docUri, predicate: RDF_TYPE, object: docTypeForCategory(input.category) },
    { subject: docUri, predicate: RDFS_LABEL, object: { value: input.title } },
    { subject: docUri, predicate: `${WJD_NS}category`, object: { value: input.category } },
    { subject: docUri, predicate: `${WJD_NS}status`, object: { value: input.status } },
    {
      subject: docUri,
      predicate: `${WJD_NS}updatedAt`,
      object: { value: input.updatedAt, datatype: `${XSD_NS}dateTime` }
    },
    { subject: docUri, predicate: `${WJD_NS}authorIdentity`, object: { value: input.authorIdentity } },
    { subject: docUri, predicate: `${WJD_NS}contentHash`, object: { value: contentHash } },
    {
      subject: docUri,
      predicate: `${WJD_NS}chunkCount`,
      object: { value: String(chunks.length), datatype: `${XSD_NS}integer` }
    }
  ]

  for (const chunk of chunks) {
    const chunkUri = `${docUri}:chunk:${chunk.index}`
    quads.push(
      { subject: chunkUri, predicate: RDF_TYPE, object: `${WJD_NS}Chunk` },
      { subject: chunkUri, predicate: `${WJD_NS}of`, object: docUri },
      {
        subject: chunkUri,
        predicate: `${WJD_NS}index`,
        object: { value: String(chunk.index), datatype: `${XSD_NS}integer` }
      },
      { subject: chunkUri, predicate: `${WJD_NS}sha256`, object: { value: chunk.sha256 } },
      { subject: chunkUri, predicate: `${WJD_NS}body`, object: { value: chunk.text } }
    )
  }

  return quads
}
