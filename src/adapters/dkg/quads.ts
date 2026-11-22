import { createHash } from 'node:crypto'
import type { DkgQuad } from './client.js'
import type { Chunk } from '../../canonical/chunker.js'
import { canonicalJson } from '../../canonical/jcs.js'
import type { RevisionEnvelope } from '../../domain/revisions/envelope.js'

/** DATA_MODEL §1/§2 vocabulary. P2 writes and P3 parses must agree 1-for-1. */
export const WJD_NS = 'https://wikijs-dkg.opendkg.org/ns#'
export const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
export const XSD_NS = 'http://www.w3.org/2001/XMLSchema#'
export const DEFAULT_MAX_KA_BYTES = 3 * 1024 * 1024
/** Local collision widening for `revIdShort`; 16 is the documented default. */
export const REV_SHORT_LENGTHS = [16, 24, 32, 48, 64] as const

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function iri(local: string): string {
  return `${WJD_NS}${local}`
}

function literal(value: string, datatype?: 'integer' | 'boolean' | 'dateTime'): DkgQuad['object'] {
  return datatype === undefined ? { value } : { value, datatype: `${XSD_NS}${datatype}` }
}

function quad(subject: string, predicate: string, object: DkgQuad['object']): DkgQuad {
  return { subject, predicate, object }
}

/** `sha256(globalPageId)[0:16]`; identical on every installation that has the page. */
export function pageKeyFor(globalPageId: string): string {
  return sha256Hex(globalPageId).slice(0, 16)
}

/** `sha256(workspaceId)[0:8]`; names the per-workspace head KA. */
export function workspaceShortFor(workspaceId: string): string {
  return sha256Hex(workspaceId).slice(0, 8)
}

function digestHex(revisionId: string): string {
  return revisionId.startsWith('sha256:') ? revisionId.slice('sha256:'.length) : revisionId
}

export function revisionShort(revisionId: string, length = 16): string {
  if (length < 16 || length > 64) throw new RangeError('revIdShort length must be within 16..64')
  return digestHex(revisionId).slice(0, length)
}

export function revisionKaName(pageKey: string, revShort: string): string {
  return `wj-rev-${pageKey}-${revShort}`
}

export function headKaName(pageKey: string, workspaceShort: string): string {
  return `wj-head-${pageKey}-${workspaceShort}`
}

export function revisionIri(pageKey: string, revShort: string): string {
  return iri(`rev/${pageKey}/${revShort}`)
}

export function chunkIri(pageKey: string, revShort: string, index: number): string {
  return iri(`chunk/${pageKey}/${revShort}/${index}`)
}

export function headIri(pageKey: string, workspaceShort: string): string {
  return iri(`head/${pageKey}/${workspaceShort}`)
}

export interface RevisionQuadInput {
  revision: RevisionEnvelope
  pageKey: string
  revShort: string
  chunks: readonly Chunk[]
  /** Additional KA names when the revision is split; part 1 carries the manifest. */
  partNames?: readonly string[]
}

function envelopeQuads(input: RevisionQuadInput): DkgQuad[] {
  const { revision, pageKey, revShort } = input
  const subject = revisionIri(pageKey, revShort)
  const presentation = canonicalJson({
    description: revision.description,
    links: revision.links,
    sources: revision.sources,
    tags: revision.tags
  })
  const quads: DkgQuad[] = [
    quad(subject, RDF_TYPE, iri('Revision')),
    quad(subject, iri('schemaVersion'), literal(String(revision.schemaVersion), 'integer')),
    quad(subject, iri('revisionId'), literal(revision.revisionId)),
    quad(subject, iri('pageId'), literal(revision.pageId)),
    ...revision.parentRevisionIds.map((parentId) =>
      quad(subject, iri('parentRevisionId'), literal(parentId))
    ),
    quad(subject, iri('authorIdentity'), literal(revision.authorIdentity)),
    quad(subject, iri('authorType'), literal(revision.authorType)),
    quad(subject, iri('originWorkspace'), literal(revision.workspaceId)),
    quad(subject, iri('originNodeIdentity'), literal(revision.originNodeIdentity)),
    quad(subject, iri('operation'), literal(revision.operation)),
    quad(subject, iri('path'), literal(revision.path)),
    quad(subject, iri('locale'), literal(revision.locale)),
    quad(subject, iri('title'), literal(revision.title)),
    quad(subject, iri('contentHash'), literal(revision.contentHash)),
    quad(subject, iri('byteLength'), literal(String(Buffer.byteLength(revision.content, 'utf8')), 'integer')),
    quad(subject, iri('chunkCount'), literal(String(input.chunks.length), 'integer')),
    quad(subject, iri('deleted'), literal(revision.operation === 'delete' ? 'true' : 'false', 'boolean')),
    quad(subject, iri('format'), literal(revision.format)),
    quad(subject, iri('policyVersion'), literal(String(revision.policyVersion), 'integer')),
    quad(subject, iri('createdAt'), literal(revision.createdAt, 'dateTime')),
    quad(subject, iri('presentation'), literal(presentation))
  ]

  for (const name of input.partNames ?? []) {
    quads.push(quad(subject, iri('partName'), literal(name)))
  }
  return quads
}

function chunkQuads(
  pageKey: string,
  revShort: string,
  total: number,
  chunks: readonly Chunk[]
): DkgQuad[] {
  const revision = revisionIri(pageKey, revShort)
  return chunks.flatMap((chunk) => {
    const subject = chunkIri(pageKey, revShort, chunk.index)
    return [
      quad(subject, RDF_TYPE, iri('Chunk')),
      quad(subject, iri('of'), revision),
      quad(subject, iri('index'), literal(String(chunk.index), 'integer')),
      quad(subject, iri('total'), literal(String(total), 'integer')),
      quad(subject, iri('sha256'), literal(chunk.sha256)),
      quad(subject, iri('body'), literal(chunk.text))
    ]
  })
}

export function buildRevisionQuads(input: RevisionQuadInput): DkgQuad[] {
  return [...envelopeQuads(input), ...chunkQuads(input.pageKey, input.revShort, input.chunks.length, input.chunks)]
}

export interface RevisionPart {
  index: number
  name: string
  chunkCount: number
  quads: DkgQuad[]
}

export interface RevisionPartsInput {
  revision: RevisionEnvelope
  pageKey: string
  revShort: string
  chunks: readonly Chunk[]
  maxKaBytes?: number
}

/**
 * Split oversized revisions across revision KAs. Part 1 keeps the canonical name
 * and carries `wjd:partName` links to `…-p2`, `…-p3`; every part repeats the full
 * envelope so any single part is self-describing. No chunk is dropped.
 */
export function buildRevisionParts(input: RevisionPartsInput): RevisionPart[] {
  const maxKaBytes = input.maxKaBytes ?? DEFAULT_MAX_KA_BYTES
  const baseName = revisionKaName(input.pageKey, input.revShort)
  const envelope = envelopeQuads({ ...input, partNames: [] })
  // Reserve room for manifest literals and JSON framing; scale down for small test budgets.
  const reserve = Math.min(8 * 1024, Math.max(512, Math.floor(maxKaBytes / 8)))
  const budget = maxKaBytes - reserve
  if (estimateKaBytes(envelope) > budget) {
    throw new Error(`revision envelope exceeds maxKaBytes (${maxKaBytes})`)
  }

  const groups: Chunk[][] = []
  let current: Chunk[] = []
  for (const chunk of input.chunks) {
    const next = [...current, chunk]
    const candidate = [...envelope, ...chunkQuads(input.pageKey, input.revShort, input.chunks.length, next)]
    if (current.length > 0 && estimateKaBytes(candidate) > budget) {
      groups.push(current)
      current = [chunk]
    } else {
      current = next
    }
  }
  if (current.length > 0 || groups.length === 0) groups.push(current)

  const materialize = (): RevisionPart[] => {
    const names = groups.map((_, index) => (index === 0 ? baseName : `${baseName}-p${index + 1}`))
    const manifest = names.slice(1)
    return groups.map((group, index) => ({
      index,
      name: names[index]!,
      chunkCount: group.length,
      quads: [
        // `chunkCount` is the revision total on every part, matching `wjd:total`.
        ...envelopeQuads({
          ...input,
          chunks: input.chunks,
          ...(index === 0 && manifest.length > 0 ? { partNames: manifest } : {})
        }),
        ...chunkQuads(input.pageKey, input.revShort, input.chunks.length, group)
      ]
    }))
  }

  let parts = materialize()
  // The manifest lives in part 1; if it pushes the part over budget, move chunks out.
  while (estimateKaBytes(parts[0]!.quads) > maxKaBytes) {
    const moved = groups[0]!.pop()
    if (!moved) throw new Error(`revision envelope plus manifest exceeds maxKaBytes (${maxKaBytes})`)
    if (groups.length === 1) groups.push([])
    groups[1]!.unshift(moved)
    parts = materialize()
  }
  return parts
}

export interface HeadQuadInput {
  pageId: string
  workspace: string
  workspaceShort: string
  acceptedHead: readonly string[]
  proposedTip: readonly string[]
  updatedAt: string
  generation: number
}

export function buildHeadQuads(input: HeadQuadInput): DkgQuad[] {
  const pageKey = pageKeyFor(input.pageId)
  const subject = headIri(pageKey, input.workspaceShort)
  return [
    quad(subject, RDF_TYPE, iri('Head')),
    quad(subject, iri('pageId'), literal(input.pageId)),
    quad(subject, iri('workspace'), literal(input.workspace)),
    ...input.acceptedHead.map((revisionId) =>
      quad(subject, iri('acceptedHead'), literal(revisionId))
    ),
    ...input.proposedTip.map((revisionId) => quad(subject, iri('proposedTip'), literal(revisionId))),
    quad(subject, iri('updatedAt'), literal(input.updatedAt, 'dateTime')),
    quad(subject, iri('generation'), literal(String(input.generation), 'integer'))
  ]
}

/** Deterministic size proxy: the JSON quad payload the node receives. */
export function estimateKaBytes(quads: readonly DkgQuad[]): number {
  return Buffer.byteLength(JSON.stringify(quads), 'utf8')
}

function escapeLiteral(text: string): string {
  return text.replace(/[\\"\n\r\t\u0000-\u001f]/g, (char) => {
    switch (char) {
      case '\\':
        return '\\\\'
      case '"':
        return '\\"'
      case '\n':
        return '\\n'
      case '\r':
        return '\\r'
      case '\t':
        return '\\t'
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    }
  })
}

function nquadTerm(term: DkgQuad['object']): string {
  if (typeof term === 'string') return `<${term}>`
  const value = `"${escapeLiteral(term.value)}"`
  if (term.language) return `${value}@${term.language}`
  if (term.datatype) return `${value}^^<${term.datatype}>`
  return value
}

/** Stable N-Quads rendering for dry-run output and digests; never sent to the node. */
export function toNQuads(quads: readonly DkgQuad[]): string {
  return quads
    .map((entry) => `<${entry.subject}> <${entry.predicate}> ${nquadTerm(entry.object)} .`)
    .join('\n')
}

export function quadDigest(quads: readonly DkgQuad[]): string {
  return `sha256:${sha256Hex(toNQuads(quads))}`
}
