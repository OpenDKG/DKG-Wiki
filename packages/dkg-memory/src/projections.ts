// SPDX-License-Identifier: GPL-3.0-or-later
import { contentHash } from '@opendkg/core'
import {
  evaluatePublicationBoundary,
  OPENDKG_HANDBOOK_PUBLICATION_POLICY,
  type PublicationBoundaryDecision,
  type PublicationBoundaryPolicy
} from './privacy-policy.js'
import { unescapeRdfLiteral } from './rdf.js'

export interface SimpleQuad {
  subject: string
  predicate: string
  object: string
}

export type ProjectedKind =
  | 'spark_clip'
  | 'citation_alert'
  | 'plan'
  | 'handoff'
  | 'decision'
  | 'orchestration'
  | 'generic'

export type ProjectedLayer = 'wm' | 'swm' | 'archive'

export interface ProjectedMarkdownResult {
  kind: ProjectedKind
  graphSlug: string
  mountPath: string
  title: string
  markdown: string
  contentHash: string
  boundary: PublicationBoundaryDecision
  metadata: Record<string, unknown>
}

const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const GS_NS = 'urn:graphspark:'
const SW_NS = 'urn:source-watch:'
const SW_ALT_NS = 'https://opendkg.ai/source-watch#'
const WJD_NS = 'https://opendkg.ai/wikijs-dkg#'

const NQUAD_TERM_RE = /^\s*(<[^>]+>|_:[A-Za-z0-9_-]+)\s+(<[^>]+>)\s+(.+?)(?:\s+(<[^>]+>))?\s*\.\s*$/

function parseObjectTerm(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1)
  }
  const typedMatch = /^"((?:[^"\\]|\\.)*)"(?:\^\^<[^>]+>|@[A-Za-z-]+)?$/.exec(trimmed)
  if (typedMatch && typedMatch[1] !== undefined) {
    return unescapeRdfLiteral(typedMatch[1])
  }
  return trimmed
}

function unquoteAngle(term: string): string {
  const trimmed = term.trim()
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed
}

/** Parses N-Quads / N-Triples text lines into normalized `SimpleQuad[]`. */
export function parseNQuadsToSimpleQuads(nquads: string): SimpleQuad[] {
  const quads: SimpleQuad[] = []
  for (const line of nquads.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = NQUAD_TERM_RE.exec(trimmed)
    if (!match) continue
    const [, rawSubj, rawPred, rawObj] = match
    if (!rawSubj || !rawPred || rawObj === undefined) continue
    quads.push({
      subject: unquoteAngle(rawSubj),
      predicate: unquoteAngle(rawPred),
      object: rawObj.trim()
    })
  }
  return quads
}

function isTypePredicate(predicate: string): boolean {
  return predicate === RDF_TYPE || predicate === 'rdf:type' || predicate === 'a'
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
  for (const q of quads) {
    if (match(q.predicate)) {
      const value = parseObjectTerm(q.object).trim()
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

export function sanitizeGraphSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '')
  return cleaned || 'default-graph'
}

function sanitizeAssetSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'asset'
}

/**
 * Detects high-level collaboration and cross-repo asset kinds from RDF quads:
 * - `spark_clip`: `OpenDKG/graphspark` (`gs:SparkClip`)
 * - `citation_alert`: `OpenDKG/Source-Watch` (`sw:CitationAlert`)
 * - `orchestration` / `handoff` / `plan` / `decision` / `generic`
 */
export function detectAssetKind(
  quads: readonly SimpleQuad[],
  categoryHint?: string
): ProjectedKind {
  const types = valuesFor(quads, isTypePredicate)
  const subjects = quads.map((q) => q.subject)
  const predicates = quads.map((q) => q.predicate)

  const isSparkClip =
    types.some((t) => t === `${GS_NS}SparkClip` || t === 'gs:SparkClip') ||
    subjects.some((s) => s.startsWith(`${GS_NS}clip:`)) ||
    predicates.some((p) => p === `${GS_NS}intent` || p === `${GS_NS}triageStatus` || p === `${GS_NS}quote`) ||
    categoryHint === 'sparks'
  if (isSparkClip) return 'spark_clip'

  const isCitationAlert =
    types.some(
      (t) =>
        t === `${SW_NS}CitationAlert` ||
        t === `${SW_ALT_NS}CitationAlert` ||
        t === 'sw:CitationAlert'
    ) ||
    subjects.some((s) => s.startsWith(`${SW_NS}`) || s.startsWith('dkgrec_')) ||
    predicates.some(
      (p) =>
        p === `${SW_NS}passageDigest` ||
        p === `${SW_ALT_NS}passageDigest` ||
        p === `${SW_NS}newEvidenceDigest` ||
        p === `${SW_ALT_NS}newEvidenceDigest`
    ) ||
    categoryHint === 'alerts'
  if (isCitationAlert) return 'citation_alert'

  const hasCodeQueue = [...types, ...subjects, ...predicates].some((v) => v.includes('ns/code-queue#'))
  if (hasCodeQueue || categoryHint === 'orchestration') return 'orchestration'

  const isHandoff =
    types.some(
      (t) =>
        t === 'urn:dkg:coding:SessionHandoff' ||
        t === 'urn:tracabot:SessionArtifact' ||
        t.startsWith('urn:opendkg:handoff:')
    ) ||
    subjects.some((s) => s.startsWith('urn:dkg:coding:session:') || s.startsWith('urn:opendkg:handoff:')) ||
    categoryHint === 'handoffs'
  if (isHandoff) return 'handoff'

  if (types.includes(`${WJD_NS}DevPlan`) || categoryHint === 'plans') return 'plan'
  if (types.includes(`${WJD_NS}Decision`) || categoryHint === 'decisions') return 'decision'

  return 'generic'
}

function categoryDirForKind(kind: ProjectedKind): string {
  switch (kind) {
    case 'spark_clip':
      return 'sparks'
    case 'citation_alert':
      return 'alerts'
    case 'plan':
      return 'plans'
    case 'handoff':
      return 'handoffs'
    case 'decision':
      return 'decisions'
    case 'orchestration':
      return 'orchestration'
    case 'generic':
      return 'assets'
  }
}

/**
 * Projects DKG Knowledge Asset quads (including GraphSpark `gs:SparkClip` and
 * Source-Watch `sw:CitationAlert`) into deterministic `/dkg/<graphSlug>/...`
 * Markdown pages with publication-boundary verification.
 */
export function projectQuadsToMarkdown(input: {
  graphSlug: string
  kaName: string
  quads: readonly SimpleQuad[]
  layer?: ProjectedLayer
  categoryHint?: string
  policy?: PublicationBoundaryPolicy
}): ProjectedMarkdownResult {
  const graphSlug = sanitizeGraphSlug(input.graphSlug)
  const kind = detectAssetKind(input.quads, input.categoryHint)
  const layer = input.layer ?? 'swm'
  const categoryDir = categoryDirForKind(kind)
  const assetSlug = sanitizeAssetSlug(input.kaName)
  const mountPath = `/dkg/${graphSlug}/${categoryDir}/${assetSlug}.md`

  let title = ''
  let markdown = ''
  let metadata: Record<string, unknown> = { kind, layer, graphSlug, kaName: input.kaName }

  if (kind === 'spark_clip') {
    const targetUrl =
      firstValue(input.quads, 'http://www.w3.org/ns/oa#hasTarget', 'oa:hasTarget', 'hasTarget') ?? ''
    title =
      firstValue(input.quads, 'https://schema.org/name', 'http://schema.org/name', 'schema:name', 'name') ??
      (targetUrl || input.kaName)
    const quote = firstValue(input.quads, `${GS_NS}quote`, 'gs:quote', 'quote') ?? ''
    const note = firstValue(input.quads, `${GS_NS}note`, 'gs:note', 'note') ?? ''
    const intent = firstValue(input.quads, `${GS_NS}intent`, 'gs:intent', 'intent') ?? 'context'
    const targetProject = firstValue(input.quads, `${GS_NS}targetProject`, 'gs:targetProject', 'targetProject')
    const triageStatus = firstValue(input.quads, `${GS_NS}triageStatus`, 'gs:triageStatus', 'triageStatus') ?? 'inbox'
    const sha256 = firstValue(input.quads, `${GS_NS}contentSha256`, 'gs:contentSha256', 'contentSha256') ?? ''
    const createdAt = firstValue(input.quads, 'https://schema.org/dateCreated', 'schema:dateCreated', 'dateCreated') ?? ''
    const tags = allValues(input.quads, `${GS_NS}tag`, 'gs:tag', 'tag')

    const lines = [
      `# ${title}`,
      '',
      `> **GraphSpark Clip (\`gs:SparkClip\`)** · layer: \`${layer}\` · triage: \`${triageStatus}\``,
      '',
      `- **Source URL:** ${targetUrl || '(unspecified)'}`,
      `- **Intent:** \`${intent}\``,
      ...(targetProject ? [`- **Target project:** \`${targetProject}\``] : []),
      ...(tags.length > 0 ? [`- **Tags:** ${tags.map((t) => `\`${t}\``).join(', ')}`] : []),
      ...(createdAt ? [`- **Captured:** ${createdAt}`] : []),
      ...(sha256 ? [`- **Content SHA-256:** \`${sha256}\``] : []),
      ''
    ]
    if (quote) {
      lines.push(...quote.split(/\r?\n/).map((l) => `> ${l}`), '')
    }
    if (note) {
      lines.push(`**Note:** ${note}`, '')
    }
    markdown = lines.join('\n')
    metadata = {
      ...metadata,
      sourceType: 'graphspark',
      targetUrl,
      intent,
      targetProject: targetProject ?? null,
      triageStatus,
      tags,
      sha256
    }
  } else if (kind === 'citation_alert') {
    const sourceUrl =
      firstValue(
        input.quads,
        `${SW_NS}canonicalSourceUrl`,
        `${SW_ALT_NS}canonicalSourceUrl`,
        'https://schema.org/url',
        'canonicalSourceUrl'
      ) ?? ''
    const sourceId = firstValue(input.quads, `${SW_NS}sourceId`, `${SW_ALT_NS}sourceId`, 'sourceId') ?? ''
    const status = firstValue(input.quads, `${SW_NS}status`, `${SW_ALT_NS}status`, 'status') ?? 'drifted'
    const reviewAction =
      firstValue(input.quads, `${SW_NS}reviewAction`, `${SW_ALT_NS}reviewAction`, 'reviewAction') ?? 'pending'
    const passageDigest =
      firstValue(input.quads, `${SW_NS}passageDigest`, `${SW_ALT_NS}passageDigest`, 'passageDigest') ?? ''
    const oldDigest =
      firstValue(input.quads, `${SW_NS}oldEvidenceDigest`, `${SW_ALT_NS}oldEvidenceDigest`, 'oldEvidenceDigest') ?? ''
    const newDigest =
      firstValue(input.quads, `${SW_NS}newEvidenceDigest`, `${SW_ALT_NS}newEvidenceDigest`, 'newEvidenceDigest') ?? ''
    const issuer = firstValue(input.quads, `${SW_NS}issuer`, `${SW_ALT_NS}issuer`, 'issuer') ?? ''
    const observedAt = firstValue(input.quads, `${SW_NS}observedAt`, `${SW_ALT_NS}observedAt`, 'observedAt') ?? ''
    const reviewedAt = firstValue(input.quads, `${SW_NS}reviewedAt`, `${SW_ALT_NS}reviewedAt`, 'reviewedAt') ?? ''
    title =
      firstValue(input.quads, 'https://schema.org/name', 'http://www.w3.org/2000/01/rdf-schema#label', 'name') ??
      `Citation Alert: ${sourceId || sourceUrl || input.kaName}`

    const lines = [
      `# ${title}`,
      '',
      `> **Source-Watch Alert (\`sw:CitationAlert\`)** · layer: \`${layer}\` · status: \`${status}\``,
      '',
      `- **Canonical Source:** ${sourceUrl || '(unspecified)'}`,
      ...(sourceId ? [`- **Source ID:** \`${sourceId}\``] : []),
      `- **Review Action:** \`${reviewAction}\``,
      ...(issuer ? [`- **Issuer:** \`${issuer}\``] : []),
      ...(passageDigest ? [`- **Passage Digest:** \`${passageDigest}\``] : []),
      ...(oldDigest ? [`- **Baseline Evidence Digest:** \`${oldDigest}\``] : []),
      ...(newDigest ? [`- **Observed Evidence Digest:** \`${newDigest}\``] : []),
      ...(observedAt ? [`- **Observed At:** ${observedAt}`] : []),
      ...(reviewedAt ? [`- **Reviewed At:** ${reviewedAt}`] : []),
      ''
    ]
    markdown = lines.join('\n')
    metadata = {
      ...metadata,
      sourceType: 'source-watch',
      sourceUrl,
      sourceId,
      status,
      reviewAction,
      passageDigest,
      oldDigest,
      newDigest,
      issuer
    }
  } else {
    title =
      firstValue(
        input.quads,
        'https://schema.org/name',
        'http://www.w3.org/2000/01/rdf-schema#label',
        'schema:name',
        'name',
        'label'
      ) ?? input.kaName
    const description =
      firstValue(input.quads, 'https://schema.org/description', 'http://schema.org/description', 'description') ?? ''
    const lines = [
      `# ${title}`,
      '',
      `> **DKG Asset (\`${kind}\`)** · layer: \`${layer}\` · mount: \`${mountPath}\``,
      ''
    ]
    if (description) lines.push(description, '')
    lines.push('| Predicate | Value |', '| --- | --- |')
    for (const q of input.quads.slice(0, 40)) {
      const pred = predicateShortName(q.predicate)
      const val = parseObjectTerm(q.object).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
      lines.push(`| \`${pred}\` | ${val} |`)
    }
    lines.push('')
    markdown = lines.join('\n')
  }

  const boundary = evaluatePublicationBoundary({
    path: mountPath,
    content: markdown,
    policy: input.policy ?? OPENDKG_HANDBOOK_PUBLICATION_POLICY
  })

  return {
    kind,
    graphSlug,
    mountPath,
    title,
    markdown,
    contentHash: contentHash(markdown),
    boundary,
    metadata
  }
}
