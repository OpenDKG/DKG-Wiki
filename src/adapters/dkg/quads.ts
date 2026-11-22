import { createHash } from 'node:crypto'
import { Parser } from 'n3'
import type { DkgQuad } from './client.js'
import { rdfLiteralBytes, type Chunk } from '../../canonical/chunker.js'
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

export function noteKaName(pageKey: string, noteShort: string): string {
  return `wj-note-${pageKey}-${noteShort}`
}

export function noteIri(pageKey: string, noteShort: string): string {
  return iri(`note/${pageKey}/${noteShort}`)
}

/**
 * Note digest over the note text, URL, cited hash and page identity. A tuple with
 * canonical JSON keeps field boundaries unambiguous; `|` concatenation would let
 * one field absorb another. The cited `sha256` alone names the source, not the
 * observation, so it cannot select the KA name.
 */
export function noteShortFor(
  note: string,
  url?: string,
  sha256?: string,
  pageId?: string
): string {
  return sha256Hex(
    canonicalJson([note, url ?? null, sha256 ?? null, pageId ?? null])
  ).slice(0, 16)
}

export interface NoteQuadInput {
  pageId: string
  pageKey: string
  noteShort: string
  note: string
  sha256: string
  authorIdentity: string
  createdAt: string
  url?: string
}

/** A bridge-owned `wjd:Note`; it names a page but never mutates one. */
export function buildNoteQuads(input: NoteQuadInput): DkgQuad[] {
  const subject = noteIri(input.pageKey, input.noteShort)
  const quads: DkgQuad[] = [
    quad(subject, RDF_TYPE, iri('Note')),
    quad(subject, iri('pageId'), literal(input.pageId)),
    quad(subject, iri('note'), literal(input.note)),
    quad(subject, iri('sha256'), literal(input.sha256)),
    quad(subject, iri('authorIdentity'), literal(input.authorIdentity)),
    quad(subject, iri('createdAt'), literal(input.createdAt, 'dateTime'))
  ]
  if (input.url !== undefined) quads.push(quad(subject, iri('url'), literal(input.url)))
  return quads
}

export interface ParsedNote {
  subject: string
  pageId: string | undefined
  url: string | undefined
  note: string | undefined
  sha256: string | undefined
  authorIdentity: string | undefined
  createdAt: string | undefined
}

/** Note quads from one KA layer; non-note subjects are ignored. */
export function parseNoteQuads(quads: readonly DkgQuad[]): ParsedNote[] {
  const subjects = groupBySubject(quads)
  const notes: ParsedNote[] = []
  for (const [subject, predicates] of subjects) {
    const isNote = (predicates.get(RDF_TYPE) ?? []).some((term) => term === iri('Note'))
    if (!isNote) continue
    notes.push({
      subject,
      pageId: firstValue(predicates, 'pageId'),
      url: firstValue(predicates, 'url'),
      note: firstValue(predicates, 'note'),
      sha256: firstValue(predicates, 'sha256'),
      authorIdentity: firstValue(predicates, 'authorIdentity'),
      createdAt: firstValue(predicates, 'createdAt')
    })
  }
  return notes
}

/** Serialized literal size of a note body; compared with `chunkBudgetBytes`. */
export function noteLiteralBytes(note: string): number {
  return rdfLiteralBytes(note)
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

function termValue(term: DkgQuad['object']): string | undefined {
  if (typeof term === 'string') return undefined
  return term.value
}

function groupBySubject(quads: readonly DkgQuad[]): Map<string, Map<string, DkgQuad['object'][]>> {
  const subjects = new Map<string, Map<string, DkgQuad['object'][]>>()
  for (const entry of quads) {
    let predicates = subjects.get(entry.subject)
    if (!predicates) {
      predicates = new Map()
      subjects.set(entry.subject, predicates)
    }
    const values = predicates.get(entry.predicate)
    if (values) values.push(entry.object)
    else predicates.set(entry.predicate, [entry.object])
  }
  return subjects
}

function valuesOf(
  predicates: Map<string, DkgQuad['object'][]> | undefined,
  predicate: string
): string[] {
  if (!predicates) return []
  return (predicates.get(`${WJD_NS}${predicate}`) ?? []).flatMap((term) => {
    const value = termValue(term)
    return value === undefined ? [] : [value]
  })
}

function firstValue(
  predicates: Map<string, DkgQuad['object'][]> | undefined,
  predicate: string
): string | undefined {
  return valuesOf(predicates, predicate)[0]
}

function integerValue(
  predicates: Map<string, DkgQuad['object'][]> | undefined,
  predicate: string
): number | undefined {
  const raw = firstValue(predicates, predicate)
  if (raw === undefined) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) ? value : undefined
}

function booleanValue(
  predicates: Map<string, DkgQuad['object'][]> | undefined,
  predicate: string
): boolean | undefined {
  const raw = firstValue(predicates, predicate)
  if (raw === undefined) return undefined
  return raw.toLowerCase() === 'true'
}

function isDkgQuad(value: unknown): value is DkgQuad {
  if (!value || typeof value !== 'object') return false
  const raw = value as Record<string, unknown>
  return (
    typeof raw.subject === 'string' &&
    typeof raw.predicate === 'string' &&
    'object' in raw &&
    (typeof raw.object === 'string' || (Boolean(raw.object) && typeof raw.object === 'object'))
  )
}

function jsonLdQuads(entry: unknown): DkgQuad[] {
  if (!entry || typeof entry !== 'object') return []
  const raw = entry as Record<string, unknown>
  const subject = typeof raw['@id'] === 'string' ? raw['@id'] : undefined
  if (!subject) return []
  const quads: DkgQuad[] = []
  for (const [predicate, value] of Object.entries(raw)) {
    if (predicate.startsWith('@')) continue
    for (const item of Array.isArray(value) ? value : [value]) pushJsonLdQuad(quads, subject, predicate, item)
  }
  return quads
}

function pushJsonLdQuad(
  quads: DkgQuad[],
  subject: string,
  predicate: string,
  value: unknown
): void {
  if (typeof value === 'string') {
    // A bare JSON-LD string is a value, not an IRI; only `{"@id": …}` names a node.
    quads.push({ subject, predicate, object: literal(value) })
    return
  }
  if (!value || typeof value !== 'object') return
  const raw = value as Record<string, unknown>
  if (typeof raw['@id'] === 'string') {
    quads.push({ subject, predicate, object: raw['@id'] })
    return
  }
  if (typeof raw['@value'] !== 'string') return
  const datatype = typeof raw['@type'] === 'string' ? raw['@type'] : undefined
  const language = typeof raw['@language'] === 'string' ? raw['@language'] : undefined
  quads.push({
    subject,
    predicate,
    object: {
      value: raw['@value'],
      ...(datatype === undefined ? {} : { datatype }),
      ...(language === undefined ? {} : { language })
    }
  })
}

function n3TermToObject(term: import('n3').Term): DkgQuad['object'] {
  if (term.termType === 'NamedNode') return term.value
  const literal = term as import('n3').Literal
  return {
    value: literal.value,
    ...(literal.datatype === undefined ? {} : { datatype: literal.datatype.value }),
    ...(literal.language === undefined || literal.language === ''
      ? {}
      : { language: literal.language })
  }
}

/**
 * KA reads may hand back the quad array the node accepts, N-Quads text, or a
 * JSON-LD array. One parser keeps the verifier independent of transport shape.
 */
export function parseRdfTermValue(raw: string): string {
  if (!raw.startsWith('"')) return raw
  try {
    const parsed = new Parser({ format: 'N-Quads' }).parse(
      `<https://example.invalid/s> <https://example.invalid/p> ${raw} .`
    )
    if (parsed.length === 1 && parsed[0]!.graph.termType === 'DefaultGraph') {
      return parsed[0]!.object.value
    }
  } catch {
    // Preserve raw value when not a valid N-Triples literal.
  }
  return raw
}

function normalizeDkgQuad(entry: DkgQuad): DkgQuad {
  if (typeof entry.object === 'string') {
    if (entry.object.startsWith('"')) {
      try {
        const parsed = new Parser({ format: 'N-Quads' }).parse(
          `<https://example.invalid/s> <https://example.invalid/p> ${entry.object} .`
        )
        if (parsed.length === 1 && parsed[0]!.graph.termType === 'DefaultGraph') {
          return {
            subject: entry.subject,
            predicate: entry.predicate,
            object: n3TermToObject(parsed[0]!.object)
          }
        }
      } catch {
        // Fall through and preserve raw string when not a valid N-Triples literal.
      }
    } else if (entry.object.startsWith('<') && entry.object.endsWith('>')) {
      return {
        subject: entry.subject,
        predicate: entry.predicate,
        object: entry.object.slice(1, -1)
      }
    }
  }
  return entry
}

export function parseQuadPayload(payload: unknown): DkgQuad[] {
  if (payload === undefined || payload === null) return []
  if (typeof payload === 'string') {
    try {
      return new Parser({ format: 'N-Quads' })
        .parse(payload)
        .map((quad) => ({
          subject: quad.subject.value,
          predicate: quad.predicate.value,
          object: n3TermToObject(quad.object)
        }))
    } catch {
      return []
    }
  }
  if (Array.isArray(payload)) {
    return payload.flatMap((entry) =>
      isDkgQuad(entry) ? [normalizeDkgQuad(entry)] : jsonLdQuads(entry)
    )
  }
  if (typeof payload === 'object') {
    const raw = payload as Record<string, unknown>
    for (const key of ['quads', 'nquads', 'data']) {
      if (key in raw) return parseQuadPayload(raw[key])
    }
  }
  return []
}

export interface ParsedChunk {
  subject: string
  index: number | undefined
  total: number | undefined
  sha256: string | undefined
  body: string | undefined
  revisionSubject: string | undefined
}

/** One revision KA (or one part of it) as the P3 reader sees it. */
export interface ParsedRevisionKa {
  subject: string | undefined
  schemaVersion: number | undefined
  revisionId: string | undefined
  pageId: string | undefined
  parentRevisionIds: string[]
  authorIdentity: string | undefined
  authorType: string | undefined
  originWorkspace: string | undefined
  originNodeIdentity: string | undefined
  operation: string | undefined
  path: string | undefined
  locale: string | undefined
  title: string | undefined
  contentHash: string | undefined
  byteLength: number | undefined
  chunkCount: number | undefined
  deleted: boolean | undefined
  format: string | undefined
  policyVersion: number | undefined
  createdAt: string | undefined
  description: string
  tags: string[]
  links: string[]
  sources: string[]
  /** Later KAs of a split revision, in write order. */
  partNames: string[]
  chunks: ParsedChunk[]
}

function isChunkSubject(predicates: Map<string, DkgQuad['object'][]>): boolean {
  if (predicates.has(`${WJD_NS}body`)) return true
  return (predicates.get(RDF_TYPE) ?? []).some((term) => term === iri('Chunk'))
}

/** Parse one KA's quads; multi-part reassembly is `mergeRevisionKas`. */
export function parseRevisionQuads(quads: readonly DkgQuad[]): ParsedRevisionKa {
  const subjects = groupBySubject(quads)
  let envelopeSubject: string | undefined
  const chunks: ParsedChunk[] = []

  for (const [subject, predicates] of subjects) {
    if (isChunkSubject(predicates)) {
      chunks.push({
        subject,
        index: integerValue(predicates, 'index'),
        total: integerValue(predicates, 'total'),
        sha256: firstValue(predicates, 'sha256'),
        body: firstValue(predicates, 'body'),
        revisionSubject: typeof predicates.get(`${WJD_NS}of`)?.[0] === 'string'
          ? (predicates.get(`${WJD_NS}of`)![0] as string)
          : undefined
      })
      continue
    }
    if (envelopeSubject === undefined) {
      if (predicates.has(`${WJD_NS}revisionId`)) envelopeSubject = subject
      else if (
        (predicates.get(RDF_TYPE) ?? []).some((term) => term === iri('Revision'))
      ) {
        envelopeSubject = subject
      }
    }
  }

  const envelope = envelopeSubject === undefined ? undefined : subjects.get(envelopeSubject)
  let description = ''
  let tags: string[] = []
  let links: string[] = []
  let sources: string[] = []
  const presentation = firstValue(envelope, 'presentation')
  if (presentation !== undefined) {
    try {
      const parsed = JSON.parse(presentation) as Record<string, unknown>
      if (typeof parsed.description === 'string') description = parsed.description
      if (Array.isArray(parsed.tags)) tags = parsed.tags.filter((tag) => typeof tag === 'string')
      if (Array.isArray(parsed.links)) links = parsed.links.filter((link) => typeof link === 'string')
      if (Array.isArray(parsed.sources)) {
        sources = parsed.sources.filter((source) => typeof source === 'string')
      }
    } catch {
      // A malformed presentation is not identity; drop it rather than fail the read.
    }
  }

  return {
    subject: envelopeSubject,
    schemaVersion: integerValue(envelope, 'schemaVersion'),
    revisionId: firstValue(envelope, 'revisionId'),
    pageId: firstValue(envelope, 'pageId'),
    parentRevisionIds: valuesOf(envelope, 'parentRevisionId'),
    authorIdentity: firstValue(envelope, 'authorIdentity'),
    authorType: firstValue(envelope, 'authorType'),
    originWorkspace: firstValue(envelope, 'originWorkspace'),
    originNodeIdentity: firstValue(envelope, 'originNodeIdentity'),
    operation: firstValue(envelope, 'operation'),
    path: firstValue(envelope, 'path'),
    locale: firstValue(envelope, 'locale'),
    title: firstValue(envelope, 'title'),
    contentHash: firstValue(envelope, 'contentHash'),
    byteLength: integerValue(envelope, 'byteLength'),
    chunkCount: integerValue(envelope, 'chunkCount'),
    deleted: booleanValue(envelope, 'deleted'),
    format: firstValue(envelope, 'format'),
    policyVersion: integerValue(envelope, 'policyVersion'),
    createdAt: firstValue(envelope, 'createdAt'),
    description,
    tags,
    links,
    sources,
    partNames: valuesOf(envelope, 'partName'),
    chunks
  }
}

export interface ReassembledRevision {
  /** The first part's envelope; later parts repeat it. */
  parsed: ParsedRevisionKa
  chunks: Chunk[]
  /** Indices below `chunkCount` that no part carried. */
  missingIndices: number[]
  /** Concatenated bodies of the chunks that are present, in index order. */
  body: string
}

/**
 * Follow a split revision: every part repeats the envelope, and chunk indices
 * are global. A gap is reported, never filled with a guess.
 */
export function mergeRevisionKas(kas: readonly ParsedRevisionKa[]): ReassembledRevision {
  const first = kas.find((ka) => ka.revisionId !== undefined) ?? kas[0]
  if (!first) throw new Error('no revision parts to merge')

  const byIndex = new Map<number, ParsedChunk>()
  for (const ka of kas) {
    for (const chunk of ka.chunks) {
      if (chunk.index === undefined) continue
      if (!byIndex.has(chunk.index)) byIndex.set(chunk.index, chunk)
    }
  }

  const chunkCount =
    first.chunkCount ??
    kas.reduce((max, ka) => Math.max(max, ka.chunks.reduce((inner, c) => Math.max(inner, c.total ?? 0), 0)), 0)
  const present = [...byIndex.values()]
    .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
    .filter((chunk): chunk is ParsedChunk & { index: number } => chunk.index !== undefined)

  const missingIndices: number[] = []
  for (let index = 0; index < chunkCount; index += 1) {
    if (!byIndex.has(index)) missingIndices.push(index)
  }

  const chunks: Chunk[] = present.map((chunk) => {
    const text = chunk.body ?? ''
    return {
      index: chunk.index,
      text,
      rdfLiteralBytes: rdfLiteralBytes(text),
      sha256: chunk.sha256 ?? ''
    }
  })

  return {
    parsed: first,
    chunks,
    missingIndices,
    body: chunks.map((chunk) => chunk.text).join('')
  }
}

/** `…/ns#rev/<pageKey>/<revShort>` back to the KA that carries it. */
export function parseRevisionIri(
  value: string
): { pageKey: string; revShort: string } | undefined {
  const prefix = iri('rev/')
  if (!value.startsWith(prefix)) return undefined
  const [pageKey, revShort] = value.slice(prefix.length).split('/')
  if (!pageKey || !revShort) return undefined
  return { pageKey, revShort }
}

export interface ParsedHead {
  subject: string | undefined
  pageId: string | undefined
  workspace: string | undefined
  acceptedHead: string[]
  proposedTip: string[]
  updatedAt: string | undefined
  generation: number
}

/**
 * Head snapshots are append-only, so a KA can carry several historical
 * `generation` values. The greatest one is the current marker (DATA_MODEL §3).
 */
export function parseHeadQuads(quads: readonly DkgQuad[]): ParsedHead {
  const subjects = groupBySubject(quads)
  let chosen: { subject: string; predicates: Map<string, DkgQuad['object'][]>; generation: number } | undefined

  for (const [subject, predicates] of subjects) {
    const generations = valuesOf(predicates, 'generation').map((raw) => Number.parseInt(raw, 10))
    const generation = Math.max(...generations.filter((value) => Number.isFinite(value)), -1)
    if (generation < 0) continue
    if (!chosen || generation > chosen.generation) chosen = { subject, predicates, generation }
  }

  if (!chosen) {
    return {
      subject: undefined,
      pageId: undefined,
      workspace: undefined,
      acceptedHead: [],
      proposedTip: [],
      updatedAt: undefined,
      generation: 0
    }
  }

  return {
    subject: chosen.subject,
    pageId: firstValue(chosen.predicates, 'pageId'),
    workspace: firstValue(chosen.predicates, 'workspace'),
    acceptedHead: valuesOf(chosen.predicates, 'acceptedHead'),
    proposedTip: valuesOf(chosen.predicates, 'proposedTip'),
    updatedAt: valuesOf(chosen.predicates, 'updatedAt').sort(
      (left, right) => Date.parse(left) - Date.parse(right)
    ).at(-1),
    generation: chosen.generation
  }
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
