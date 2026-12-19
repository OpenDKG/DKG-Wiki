// SPDX-License-Identifier: MIT
// Ported from OpenDKG/dkgswarm (collective-pushes.mjs) — runtime-agnostic base64url (no Node Buffer required).

const BASE = 'https://www.dkgswarm.com/ka/'
const NS = 'https://www.dkgswarm.com/ontology/curator/'
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'
const PREDICATES = [
  `${NS}targetPost`,
  `${NS}publisher`,
  `${NS}sourceTier`,
  'https://schema.org/dateCreated',
  'https://schema.org/expires'
] as const
const ACCOUNTS = new Set(['drevziga', 'branarakic', 'umanitek', 'origin_trail'])
const SUBJECT_RE =
  /^https:\/\/www\.dkgswarm\.com\/ka\/(?:collective-push-x-\d{8,22}|curator-push-collective[-_]?push[-_][a-zA-Z0-9._-]{1,80})$/i
const PAGE_SIZE = 20
const METADATA_LIMIT = PAGE_SIZE * PREDICATES.length * 4
const XSD_DATETIME = 'http://www.w3.org/2001/XMLSchema#dateTime'
const CURSOR_MAX_AGE_MS = 60 * 60 * 1000

export const collectivePushPageSize = PAGE_SIZE

export interface SparqlBindingRow {
  s?: string | { value?: string }
  p?: string | { value?: string }
  o?: string | { value?: string }
}

export interface CollectivePushEntry {
  subject: string
  targetPost?: string
  publisher?: string
  issuedAt?: string
  expiresAt?: string
  category: 'watcher-namespace' | 'curated-namespace' | 'unverified-metadata'
  verifiedOriginal: false
  expired?: boolean
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(cursor: string): string {
  const padded = cursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (cursor.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

function term(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string') {
    return (value as { value: string }).value
  }
  return undefined
}

function literal(value: unknown): string | null {
  const raw = term(value)
  if (typeof raw !== 'string' || raw.length > 1024 || !raw.startsWith('"')) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return null
  }
}

function validSubject(subject: unknown): subject is string {
  return typeof subject === 'string' && SUBJECT_RE.test(subject) && subject.length <= 160
}

function decodeCursor(cursor: string | undefined, now: number): { asOf: number; after: string | null } {
  if (cursor === undefined) return { asOf: now, after: null }
  if (typeof cursor !== 'string' || cursor.length > 400 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new Error('Invalid collective push cursor')
  }
  let data: Record<string, unknown>
  try {
    const raw = fromBase64Url(cursor)
    if (toBase64Url(raw) !== cursor) throw new Error('Non-canonical cursor')
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new Error('Invalid collective push cursor')
  }
  if (
    data?.v !== 1 ||
    typeof data.asOf !== 'number' ||
    !Number.isSafeInteger(data.asOf) ||
    data.asOf > now ||
    now - data.asOf > CURSOR_MAX_AGE_MS ||
    !validSubject(data.after)
  ) {
    throw new Error('Expired or invalid collective push cursor; restart without cursor')
  }
  return { asOf: data.asOf, after: data.after }
}

function encodeCursor(asOf: number, after: string): string {
  return toBase64Url(JSON.stringify({ v: 1, asOf, after }))
}

export function pushBindings(response: unknown): SparqlBindingRow[] | undefined {
  if (!response || typeof response !== 'object') return undefined
  const obj = response as { bindings?: unknown; result?: { bindings?: unknown } }
  if (Array.isArray(obj.bindings)) return obj.bindings as SparqlBindingRow[]
  if (Array.isArray(obj.result?.bindings)) return obj.result.bindings as SparqlBindingRow[]
  return undefined
}

export function pushSubjectQuery(cursor?: string, now: number = Date.now()): string {
  const { asOf, after } = decodeCursor(cursor, now)
  const cutoff = new Date(asOf).toISOString()
  return `SELECT DISTINCT ?s WHERE { ?s <${RDF_TYPE}> <${NS}CollectivePush> . ?s <https://schema.org/expires> ?expiry . FILTER(<${XSD_DATETIME}>(STR(?expiry)) > "${cutoff}"^^<${XSD_DATETIME}>) FILTER(REGEX(STR(?s), "^https://www[.]dkgswarm[.]com/ka/(collective-push-x-[0-9]{8,22}|curator-push-collective[-_]?push[-_][a-zA-Z0-9._-]{1,80})$", "i"))${after ? ` FILTER(STR(?s) < "${after}")` : ''} } ORDER BY DESC(?s) LIMIT ${PAGE_SIZE + 1}`
}

export function pushMetadataQuery(subjects: string[]): string {
  if (!Array.isArray(subjects) || !subjects.length || subjects.length > PAGE_SIZE || subjects.some((s) => !validSubject(s))) {
    throw new Error('Invalid collective push subjects')
  }
  return `SELECT ?s ?p ?o WHERE { VALUES ?s { ${subjects.map((s) => `<${s}>`).join(' ')} } ?s ?p ?o . FILTER(?p IN (${PREDICATES.map((p) => `<${p}>`).join(', ')})) } LIMIT ${METADATA_LIMIT}`
}

export function parsePushPage(
  subjectResponse: unknown,
  metadataResponse: unknown,
  cursor?: string,
  now: number = Date.now()
): { entries: CollectivePushEntry[]; nextCursor: string | null; complete: boolean } {
  const { asOf, after } = decodeCursor(cursor, now)
  const rows = pushBindings(subjectResponse)
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE + 1) {
    throw new Error('Invalid collective push subject response')
  }
  const subjects = rows.map((row) => term(row.s))
  if (
    subjects.some(
      (s, i) => !validSubject(s) || (after !== null && s >= after) || (i > 0 && s >= (subjects[i - 1] ?? ''))
    )
  ) {
    throw new Error('Invalid collective push subject order')
  }
  const page = subjects.slice(0, PAGE_SIZE) as string[]
  const metadata = pushBindings(metadataResponse)
  if (!Array.isArray(metadata) || metadata.length >= METADATA_LIMIT) {
    throw new Error('Incomplete collective push metadata response')
  }
  const fields = new Map<string, Map<string, string[]>>(page.map((s) => [s, new Map()]))
  for (const row of metadata) {
    const s = term(row.s)
    const p = term(row.p)
    const o = term(row.o)
    if (!s || !p || o === undefined || !fields.has(s) || !(PREDICATES as readonly string[]).includes(p)) {
      throw new Error('Invalid collective push metadata row')
    }
    const bucket = fields.get(s)!
    const values = bucket.get(p) ?? []
    values.push(o)
    bucket.set(p, values)
  }
  const entries: CollectivePushEntry[] = page.map((subject) => {
    const bucket = fields.get(subject)!
    if (PREDICATES.some((predicate) => !bucket.has(predicate))) {
      throw new Error('Incomplete collective push metadata response')
    }
    const get = (predicate: string, asLiteral = false): string | null => {
      const values = bucket.get(predicate) ?? []
      return values.length === 1 ? (asLiteral ? literal(values[0]) : (values[0] ?? null)) : null
    }
    const targetPost = get(`${NS}targetPost`)
    const publisher = get(`${NS}publisher`, true)
    const sourceTier = get(`${NS}sourceTier`, true)
    const issuedAt = get('https://schema.org/dateCreated', true)
    const expiresAt = get('https://schema.org/expires', true)
    const direct = subject.startsWith(`${BASE}collective-push-x-`)
    const id = direct
      ? subject.match(/(\d{8,22})$/)?.[1]
      : targetPost?.match(/^https:\/\/x\.com\/i\/status\/(\d{8,22})$/)?.[1]
    const valid =
      Boolean(id) &&
      targetPost === `https://x.com/i/status/${id}` &&
      typeof publisher === 'string' &&
      publisher.length <= 80 &&
      typeof issuedAt === 'string' &&
      Number.isFinite(Date.parse(issuedAt)) &&
      typeof expiresAt === 'string' &&
      Number.isFinite(Date.parse(expiresAt)) &&
      Date.parse(expiresAt) > Date.parse(issuedAt) &&
      (direct
        ? sourceTier === 'trusted-source-direct' && ACCOUNTS.has(publisher.replace(/^@/, '').toLowerCase())
        : sourceTier === 'authenticated-writer-directive')

    if (!valid || !targetPost || !publisher || !issuedAt || !expiresAt) {
      return { subject, category: 'unverified-metadata', verifiedOriginal: false }
    }
    return {
      subject,
      targetPost,
      publisher,
      issuedAt,
      expiresAt,
      category: direct ? 'watcher-namespace' : 'curated-namespace',
      verifiedOriginal: false,
      expired: Date.parse(expiresAt) <= now
    }
  })

  return {
    entries,
    nextCursor: subjects.length > PAGE_SIZE ? encodeCursor(asOf, page[page.length - 1]!) : null,
    complete: subjects.length <= PAGE_SIZE
  }
}

export function validateCollectivePushInput(input: {
  name: string
  url: string
  publisher: string
  postId: string
  issuedAt: string
  expiresAt: string
  angle: string
  text: string
  now?: number
}): void {
  const now = input.now ?? Date.now()
  if (!/^\d{8,22}$/.test(input.postId)) {
    throw new Error('Collective push postId must be 8-22 digits')
  }
  const canonicalUrl = `https://x.com/i/status/${input.postId}`
  if (input.url !== canonicalUrl && !new RegExp(`^https://(?:x|twitter)\\.com/[^/]+/status/${input.postId}(?:[/?#].*)?$`, 'i').test(input.url)) {
    throw new Error(`Collective push sourceUrl must reference postId ${input.postId}`)
  }
  const issuedMs = Date.parse(input.issuedAt)
  const expiresMs = Date.parse(input.expiresAt)
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    throw new Error('Collective push issuedAt and expiresAt must be valid ISO timestamps')
  }
  if (issuedMs > now + 5 * 60 * 1000) {
    throw new Error('Collective push issuedAt cannot be more than 5 minutes in the future')
  }
  if (expiresMs <= issuedMs || expiresMs <= now) {
    throw new Error('Collective push is expired or has invalid expiry window')
  }
  const MAX_PUSH_TTL_MS = 2 * 60 * 60 * 1000
  if (expiresMs - issuedMs > MAX_PUSH_TTL_MS) {
    throw new Error('Collective push TTL cannot exceed 2 hours')
  }
  if (!input.publisher.trim() || input.publisher.length > 80) {
    throw new Error('Collective push publisher is required (max 80 chars)')
  }
  if (!input.angle.trim() || input.angle.length > 280) {
    throw new Error('Collective push angle is required (max 280 chars)')
  }
  if (input.text.trim().length < 40) {
    throw new Error('Collective push text must be at least 40 chars')
  }
}
