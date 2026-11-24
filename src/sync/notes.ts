import type { DkgQuad } from '../adapters/dkg/client.js'
import { DkgClient, DkgError } from '../adapters/dkg/client.js'
import {
  WJD_NS,
  buildNoteQuads,
  noteKaName,
  noteIri,
  noteLiteralBytes,
  noteShortFor,
  pageKeyFor,
  parseNoteQuads,
  parseQuadPayload,
  parseRdfTermValue,
  type ParsedNote
} from '../adapters/dkg/quads.js'
import type { Config, WorkspaceConfig } from '../config/index.js'
import { sha256Hex } from '../canonical/chunker.js'
import { matchPagePath, type WorkspacePolicy } from '../domain/workspaces/policy.js'
import type { Store } from '../storage/store.js'

export interface NotesContext {
  config: Config
  workspace: WorkspaceConfig
  policies: readonly WorkspacePolicy[]
  store: Store
  dkg: DkgClient
  now?: () => Date
}

export type AddSourceNoteResult =
  | { ok: true; kaName: string }
  | { ok: false; code: 'OUT_OF_SCOPE' | 'NOTE_TOO_LARGE' | 'INVALID_SHA256' | 'NOTE_CONFLICT' }

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/i

export interface AddSourceNoteInput {
  pageId: string
  note: string
  url?: string
  sha256?: string
}

function allowedPage(context: NotesContext, pageId: string) {
  const state = context.store.getPageState(context.workspace.contextGraphId, pageId)
  if (!state) return undefined
  if (state.is_private_flag !== 0) return undefined
  const decision = matchPagePath(state.path, context.policies)
  if (!decision.allowed) return undefined
  if (decision.workspace.contextGraphId !== context.workspace.contextGraphId) return undefined
  const heads = context.store.currentAcceptedRevisions(
    pageId,
    parseAcceptedHeadIds(state.accepted_head_ids_json)
  )
  for (const head of heads) {
    const headDecision = matchPagePath(head.path, context.policies)
    if (
      !headDecision.allowed ||
      headDecision.workspace.contextGraphId !== context.workspace.contextGraphId
    ) {
      return undefined
    }
  }
  return state
}

function parseAcceptedHeadIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

/** A 409 is success only if the shared KA holds exactly the note fields we wrote. */
async function existingNoteMatches(
  context: NotesContext,
  expected: {
    kaName: string
    subject: string
    input: AddSourceNoteInput
    sha256: string
  }
): Promise<boolean> {
  try {
    const layer = await context.dkg.getKnowledgeAssetLayer(
      expected.kaName,
      'swm',
      context.workspace.contextGraphId
    )
    const quads =
      layer.quads !== undefined
        ? parseQuadPayload(layer.quads)
        : parseQuadPayload(
            (
              (await context.dkg.getKnowledgeAsset(
                expected.kaName,
                context.workspace.contextGraphId
              )) as { quads?: unknown }
            ).quads
          )
    return parseNoteQuads(quads).some(
      (note) =>
        note.subject === expected.subject &&
        note.pageId === expected.input.pageId &&
        note.note === expected.input.note &&
        note.sha256 === expected.sha256 &&
        (note.url ?? undefined) === (expected.input.url ?? undefined)
    )
  } catch {
    // Missing, unshared or unreadable: the name collision is not proven benign.
    return false
  }
}

/**
 * Write a bridge-owned `wjd:Note` KA. It never calls a Wiki.js route and never
 * changes a page; the size check happens before `createKnowledgeAsset`.
 */
export async function addSourceNote(
  context: NotesContext,
  input: AddSourceNoteInput
): Promise<AddSourceNoteResult> {
  const state = allowedPage(context, input.pageId)
  if (!state) return { ok: false, code: 'OUT_OF_SCOPE' }
  if (input.sha256 !== undefined && !SHA256_PATTERN.test(input.sha256)) {
    return { ok: false, code: 'INVALID_SHA256' }
  }
  if (noteLiteralBytes(input.note) > context.config.chunkBudgetBytes) {
    return { ok: false, code: 'NOTE_TOO_LARGE' }
  }

  const sha256 = input.sha256 ?? `sha256:${sha256Hex(input.note)}`
  const noteShort = noteShortFor(input.note, input.url, sha256, input.pageId)
  const pageKey = pageKeyFor(input.pageId)
  const kaName = noteKaName(pageKey, noteShort)
  let authorIdentity = context.workspace.workspaceId
  try {
    const identity = await context.dkg.getAgentIdentity()
    authorIdentity = identity.agentDid ?? `did:dkg:agent:${identity.agentAddress}`
  } catch {
    // Attribution falls back to the workspace when the node cannot name the agent.
  }
  const quads = buildNoteQuads({
    pageId: input.pageId,
    pageKey,
    noteShort,
    note: input.note,
    sha256,
    authorIdentity,
    createdAt: (context.now?.() ?? new Date()).toISOString(),
    ...(input.url === undefined ? {} : { url: input.url })
  })
  const contextGraphId = context.workspace.contextGraphId

  try {
    await context.dkg.createKnowledgeAsset({
      contextGraphId,
      name: kaName,
      quads,
      finalize: false
    })
    await context.dkg.finalizeWm(kaName, { contextGraphId })
    await context.dkg.shareSwm(kaName, { contextGraphId })
  } catch (error) {
    // An identical note is idempotent only when the existing KA proves it: same
    // subject, page, note, URL and cited hash, and an actually shared SWM layer.
    if (!(error instanceof DkgError && error.status === 409)) throw error
    const identical = await existingNoteMatches(context, {
      kaName,
      subject: noteIri(pageKey, noteShort),
      input,
      sha256
    })
    if (!identical) return { ok: false, code: 'NOTE_CONFLICT' }
  }

  context.store.writeAudit({
    ts: (context.now?.() ?? new Date()).toISOString(),
    principal: 'agent',
    action: 'add_source',
    context_graph_id: contextGraphId,
    global_page_id: input.pageId,
    revision_id: null,
    submission_id: null,
    ka_name: kaName,
    idempotency_key: null,
    outcome: 'stored',
    error_code: null
  })
  return { ok: true, kaName }
}

export interface RelatedKnowledge {
  pageId: string
  path: string
  revisionId: string | null
  contentHash: string | null
  citations: Array<{
    revisionId: string
    contentHash: string
    path: string
    createdAt: string
  }>
  notes: Array<{
    subject: string
    url?: string
    note?: string
    sha256?: string
    createdAt?: string
  }>
  links: string[]
}

function bindingValue(binding: Record<string, unknown>, key: string): string | undefined {
  const value = binding[key] ?? binding[`?${key}`]
  if (typeof value === 'string') return parseRdfTermValue(value)
  if (value && typeof value === 'object') {
    const raw = (value as Record<string, unknown>).value
    if (typeof raw === 'string') return raw
  }
  return undefined
}

function escapeSparql(text: string): string {
  return text.replace(/[\\"\n\r\t]/g, (char) => {
    switch (char) {
      case '\\':
        return '\\\\'
      case '"':
        return '\\"'
      case '\n':
        return '\\n'
      case '\r':
        return '\\r'
      default:
        return '\\t'
    }
  })
}

async function queryNotes(
  context: NotesContext,
  pageId: string
): Promise<ParsedNote[]> {
  const wjd = `<${WJD_NS}`
  const sparql =
    `SELECT ?s ?note ?url ?sha256 ?authorIdentity ?createdAt WHERE {` +
    ` ?s a ${wjd}Note> ; ${wjd}pageId> "${escapeSparql(pageId)}" .` +
    ` OPTIONAL { ?s ${wjd}note> ?note }` +
    ` OPTIONAL { ?s ${wjd}url> ?url }` +
    ` OPTIONAL { ?s ${wjd}sha256> ?sha256 }` +
    ` OPTIONAL { ?s ${wjd}authorIdentity> ?authorIdentity }` +
    ` OPTIONAL { ?s ${wjd}createdAt> ?createdAt } }`
  try {
    const body = await context.dkg.querySparql({
      sparql,
      contextGraphId: context.workspace.contextGraphId,
      view: 'shared-working-memory'
    })
    const rows = Array.isArray(body.bindings)
      ? body.bindings
      : Array.isArray((body.results as Record<string, unknown> | undefined)?.bindings)
        ? ((body.results as Record<string, unknown>).bindings as unknown[])
        : Array.isArray((body.result as Record<string, unknown> | undefined)?.bindings)
          ? ((body.result as Record<string, unknown>).bindings as unknown[])
          : []
    const notes: ParsedNote[] = []
    for (const entry of rows) {
      if (!entry || typeof entry !== 'object') continue
      const binding = entry as Record<string, unknown>
      const subject = bindingValue(binding, 's')
      if (!subject) continue
      notes.push({
        subject,
        pageId,
        url: bindingValue(binding, 'url'),
        note: bindingValue(binding, 'note'),
        sha256: bindingValue(binding, 'sha256'),
        authorIdentity: bindingValue(binding, 'authorIdentity'),
        createdAt: bindingValue(binding, 'createdAt')
      })
    }
    return notes
  } catch {
    return []
  }
}

/** Local note KAs this bridge wrote, read back from SWM by their audited name. */
async function localNotes(
  context: NotesContext,
  pageId: string
): Promise<ParsedNote[]> {
  const notes: ParsedNote[] = []
  for (const ref of context.store.listNoteKaNames(
    context.workspace.contextGraphId,
    pageId
  )) {
    try {
      const layer = await context.dkg.getKnowledgeAssetLayer(
        ref.ka_name,
        'swm',
        context.workspace.contextGraphId
      )
      notes.push(...parseNoteQuads(parseQuadPayload(layer.quads) as DkgQuad[]))
    } catch {
      // A note whose SWM layer expired is reported by its absence, not guessed.
    }
  }
  return notes
}

/**
 * Citations and bridge notes for an allowlisted page. Peer-authored notes come
 * from SPARQL; this bridge's notes are read by the KA name in `audit_log`.
 */
export async function getRelatedKnowledge(
  context: NotesContext,
  pageId: string
): Promise<RelatedKnowledge | undefined> {
  const state = allowedPage(context, pageId)
  if (!state) return undefined

  const pathAllowed = (path: string): boolean => {
    const decision = matchPagePath(path, context.policies)
    return (
      decision.allowed &&
      decision.workspace.contextGraphId === context.workspace.contextGraphId
    )
  }
  const revisions = context.store
    .listRevisionsByPage(pageId)
    .filter((row) => row.acceptance === 'accepted' && pathAllowed(row.path))
  const headIds = parseAcceptedHeadIds(state.accepted_head_ids_json)
  const head = context.store.currentAcceptedRevisions(pageId, headIds)[0]
  const latest = head && pathAllowed(head.path) ? head : undefined
  const citations = revisions.map((row) => ({
    revisionId: row.revision_id,
    contentHash: row.content_hash,
    path: row.path,
    createdAt: row.received_at
  }))

  const bySubject = new Map<string, ParsedNote>()
  for (const note of [...(await localNotes(context, pageId)), ...(await queryNotes(context, pageId))]) {
    if (!bySubject.has(note.subject)) bySubject.set(note.subject, note)
  }
  const notes = [...bySubject.values()].map((note) => ({
    subject: note.subject,
    ...(note.url === undefined ? {} : { url: note.url }),
    ...(note.note === undefined ? {} : { note: note.note }),
    ...(note.sha256 === undefined ? {} : { sha256: note.sha256 }),
    ...(note.createdAt === undefined ? {} : { createdAt: note.createdAt })
  }))
  const links = [...new Set(notes.flatMap((note) => (note.url === undefined ? [] : [note.url])))]

  return {
    pageId,
    path: state.path,
    revisionId: latest?.revision_id ?? null,
    contentHash: latest?.content_hash ?? null,
    citations,
    notes,
    links
  }
}
