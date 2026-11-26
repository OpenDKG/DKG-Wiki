// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { sha256Hex } from '@opendkg/core'
import type { EmbeddingProvider, SynthesisMode } from '../ai-provider.js'
import { recordAiEvent, type AiRuntime, type ResolvedAi } from '../ai-runtime.js'
import {
  chunkSourceMarkdownWithEmbeddings,
  generateStudioArtifactWithLlm,
  synthesizeGroundedAnswerWithLlm
} from '../notebook-engine.js'
import type {
  NodeStore,
  NotebookCitation,
  NotebookNoteRow,
  NotebookStore,
  NoteStore,
  PrincipalRow
} from '@opendkg/db'
import type { MemoryService } from '@opendkg/dkg-memory'
import type { Action } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import type { NoteEnrichmentWorker } from '../enrichment.js'
import {
  chunkSourceMarkdown,
  generateStudioArtifact,
  STUDIO_ARTIFACT_KINDS,
  synthesizeGroundedAnswer,
  type StudioArtifactKind
} from '../notebook-engine.js'
import { revisionRefForNode } from './memory.js'

export interface NotebookRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly notes?: NoteStore
  readonly notebooks?: NotebookStore
  readonly memory?: MemoryService
  readonly enrichment: NoteEnrichmentWorker | null
  readonly bus?: { publish(event: unknown): void }
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly verifyHierarchy: (
    workspaceId: string,
    projectId?: string,
    moduleId?: string | null
  ) => Promise<boolean>
  readonly resolveReadableScope: (
    workspaceId: string,
    requestedModuleId?: string | null
  ) => Promise<{ ok: true; moduleId?: string; allowedModuleIds?: string[] } | { ok: false }>
  readonly sendJson: (
    response: ServerResponse,
    status: number,
    body: unknown,
    headers?: Record<string, string>
  ) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
  readonly publishLatest: (
    bus: { publish(event: unknown): void } | undefined,
    store: NodeStore,
    workspaceId: string
  ) => Promise<void>
  /** Egress-policy-aware provider resolution; every model call below goes through it. */
  readonly aiRuntime: AiRuntime
}

function resolveAi(ctx: NotebookRouteContext, notebook: { workspaceId: string; moduleId: string | null }): Promise<ResolvedAi> {
  const principal = ctx.principal
  return ctx.aiRuntime.resolve({
    workspaceId: notebook.workspaceId,
    moduleId: notebook.moduleId,
    principal: principal ? { id: principal.id, kind: principal.kind } : null
  })
}

function egressPayload(ai: ResolvedAi) {
  return {
    egressPolicy: ai.disclosure.egressPolicy,
    endpointClass: ai.disclosure.endpointClass,
    consentRecorded: ai.disclosure.consentRecorded,
    blockedReason: ai.disclosure.blockedReason
  }
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

function reqString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`missing_${key}`)
  return value
}

function optString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

function parseCitations(raw: unknown): NotebookCitation[] {
  if (!Array.isArray(raw)) return []
  const result: NotebookCitation[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.sourceId !== 'string' || typeof rec.chunkId !== 'string') continue
    result.push({
      marker: typeof rec.marker === 'number' ? rec.marker : result.length + 1,
      sourceId: rec.sourceId,
      chunkId: rec.chunkId,
      headingPath: typeof rec.headingPath === 'string' ? rec.headingPath : '',
      sourceTitle: typeof rec.sourceTitle === 'string' ? rec.sourceTitle : '',
      quote: typeof rec.quote === 'string' ? rec.quote : ''
    })
  }
  return result
}

async function indexSourceContent(
  notebooks: NotebookStore,
  input: {
    notebookId: string
    workspaceId: string
    sourceNodeId: string | null
    sourceType: string
    title: string
    dkgUal: string | null
    rawContent: string
    isSelected: boolean
    createdBy: string
  },
  embeddingProvider?: EmbeddingProvider | null
) {
  const source = await notebooks.addSource({
    notebookId: input.notebookId,
    workspaceId: input.workspaceId,
    sourceNodeId: input.sourceNodeId,
    sourceType: input.sourceType,
    title: input.title,
    dkgUal: input.dkgUal,
    contentHash: sha256Hex(input.rawContent),
    isSelected: input.isSelected,
    syncStatus: 'pending',
    createdBy: input.createdBy
  })

  try {
    const { chunks, embeddingMode } = await chunkSourceMarkdownWithEmbeddings(input.rawContent, { embeddingProvider })
    const storedChunks = await notebooks.replaceChunks(source.id, input.notebookId, chunks)
    const indexed = await notebooks.updateSourceSync(source.id, {
      syncStatus: 'indexed',
      syncError: null
    })
    return { source: indexed ?? source, chunkCount: storedChunks.length, embeddingMode }
  } catch (error) {
    await notebooks.updateSourceSync(source.id, {
      syncStatus: 'error',
      syncError: error instanceof Error ? error.message : 'chunking_failed'
    })
    throw error
  }
}

async function persistNotebookNote(
  ctx: NotebookRouteContext,
  input: {
    notebookId: string
    workspaceId: string
    projectId: string
    moduleId: string | null
    principalId: string
    originType: string
    title: string
    body: string
    citations: NotebookCitation[]
    synthesisMode?: SynthesisMode
    synthesisProvider?: string | null
    synthesisModel?: string | null
  }
): Promise<{ notebookNote: NotebookNoteRow; node: NodeEnvelope }> {
  const node = await ctx.store.create({
    type: 'note',
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    moduleId: input.moduleId,
    key: `note/nb-${randomUUID()}`,
    title: input.title,
    body: input.body,
    status: 'active',
    createdBy: input.principalId,
    meta: {
      notebookId: input.notebookId,
      originType: input.originType,
      sourceType: input.originType,
      citations: input.citations,
      tags: ['notebook'],
      ...(input.synthesisMode
        ? {
            synthesisMode: input.synthesisMode,
            synthesisProvider: input.synthesisProvider ?? null,
            synthesisModel: input.synthesisModel ?? null
          }
        : {})
    }
  })

  if (ctx.notes) {
    await ctx.notes.upsertProfile({
      nodeId: node.id,
      workspaceId: input.workspaceId,
      verificationStatus: 'local_draft',
      sourceType: input.originType
    })
    ctx.enrichment?.enqueue(node.id)
  }

  const notebookNote = await ctx.notebooks!.createNote({
    notebookId: input.notebookId,
    workspaceId: input.workspaceId,
    noteNodeId: node.id,
    originType: input.originType,
    title: input.title,
    body: input.body,
    citations: input.citations,
    createdBy: input.principalId
  })

  await ctx.publishLatest(ctx.bus, ctx.store, input.workspaceId)
  return { notebookNote, node }
}

/** Handle `/api/v1/notebooks...` routes. Returns `true` if a response was sent. */
export async function handleNotebookRoutes(ctx: NotebookRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, notebooks, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'notebooks') return false

  if (!notebooks) {
    sendProblem(response, 503, 'not_configured', 'Notebook store unavailable')
    return true
  }

  // GET /api/v1/notebooks
  if (segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    const scope = await ctx.resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
    if (!scope.ok) return true
    const items = await notebooks.listNotebooks(workspaceId, scope.moduleId, scope.allowedModuleIds)
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/notebooks
  if (segments.length === 3 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = reqString(body, 'workspaceId')
    const projectId = reqString(body, 'projectId')
    const moduleId = optString(body, 'moduleId') ?? null
    if (await ctx.denied('write', workspaceId, moduleId)) return true
    if (!(await ctx.verifyHierarchy(workspaceId, projectId, moduleId))) return true

    const created = await notebooks.createNotebook({
      workspaceId,
      projectId,
      moduleId,
      title: reqString(body, 'title'),
      editorDraft: optString(body, 'editorDraft') ?? '',
      createdBy: principal.id
    })
    sendJson(response, 201, created)
    return true
  }

  if (segments.length < 4) return false

  const notebook = await notebooks.getNotebook(segments[3]!)
  if (!notebook) {
    sendProblem(response, 404, 'not_found', 'Notebook not found')
    return true
  }

  // GET /api/v1/notebooks/:id
  if (segments.length === 4 && request.method === 'GET') {
    if (await ctx.denied('read', notebook.workspaceId, notebook.moduleId)) return true
    const [sources, messages, nbNotes] = await Promise.all([
      notebooks.listSources(notebook.id),
      notebooks.listMessages(notebook.id),
      notebooks.listNotes(notebook.id)
    ])
    const ai = await resolveAi(ctx, notebook)
    sendJson(response, 200, {
      notebook,
      sources,
      messages,
      notes: nbNotes,
      aiStatus: {
        configured: ai.disclosure.configured,
        mode: ai.disclosure.mode,
        provider: ai.disclosure.provider,
        model: ai.disclosure.model,
        ...egressPayload(ai),
        keySource: ai.disclosure.keySource,
        embedding: ai.disclosure.embedding,
        workspacePolicy: ai.disclosure.workspacePolicy,
        modulePolicy: ai.disclosure.modulePolicy,
        configError: ai.disclosure.configError
      }
    })
    return true
  }

  // PATCH /api/v1/notebooks/:id
  if (segments.length === 4 && request.method === 'PATCH') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    let title: string | undefined
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        sendProblem(response, 400, 'invalid_title', 'title must be a non-empty string')
        return true
      }
      title = body.title
    }
    let editorDraft: string | undefined
    if (body.editorDraft !== undefined) {
      if (typeof body.editorDraft !== 'string') {
        sendProblem(response, 400, 'invalid_editorDraft', 'editorDraft must be a string')
        return true
      }
      editorDraft = body.editorDraft
    }
    const updated = await notebooks.updateNotebook(notebook.id, { title, editorDraft })
    sendJson(response, 200, updated)
    return true
  }

  // POST /api/v1/notebooks/:id/sources
  if (segments.length === 5 && segments[4] === 'sources' && request.method === 'POST') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    if (body.isSelected !== undefined && typeof body.isSelected !== 'boolean') {
      sendProblem(response, 400, 'invalid_isSelected', 'isSelected must be a boolean')
      return true
    }

    const sourceNodeId = optString(body, 'sourceNodeId') ?? null
    let title: string
    let sourceType: string
    let dkgUal: string | null
    let rawContent: string

    if (sourceNodeId) {
      const node = await ctx.store.get(sourceNodeId)
      if (!node || node.deletedAt !== null) {
        sendProblem(response, 404, 'not_found', 'Source node not found')
        return true
      }
      if (node.workspaceId !== notebook.workspaceId) {
        sendProblem(response, 403, 'cross_workspace_source', 'Cannot add source from another workspace')
        return true
      }
      if (await ctx.denied('read', node.workspaceId, node.moduleId)) return true
      title = optString(body, 'title') ?? (node.title || node.key)
      sourceType = optString(body, 'sourceType') ?? node.type
      dkgUal = optString(body, 'dkgUal') ?? node.dkgRef ?? null
      rawContent = optString(body, 'rawContent') ?? (node.body || node.title || node.key)
    } else {
      title = reqString(body, 'title')
      rawContent = reqString(body, 'rawContent')
      sourceType = optString(body, 'sourceType') ?? 'markdown'
      dkgUal = optString(body, 'dkgUal') ?? null
    }

    const ai = await resolveAi(ctx, notebook)
    const indexed = await indexSourceContent(
      notebooks,
      {
        notebookId: notebook.id,
        workspaceId: notebook.workspaceId,
        sourceNodeId,
        sourceType,
        title,
        dkgUal,
        rawContent,
        isSelected: body.isSelected !== false,
        createdBy: principal!.id
      },
      ai.embedding
    )
    if (ai.embedding && indexed.embeddingMode === 'provider') {
      await recordAiEvent(ctx.store, {
        workspaceId: notebook.workspaceId,
        principalId: principal!.id,
        moduleId: notebook.moduleId,
        operation: 'embedding',
        disclosure: ai.disclosure,
        mode: 'llm_synthesized',
        provider: ai.embedding.kind,
        model: ai.embedding.model,
        inputCount: indexed.chunkCount
      })
    }
    sendJson(response, 201, indexed)
    return true
  }

  // PATCH /api/v1/notebooks/:id/sources/:sourceId
  if (segments.length === 6 && segments[4] === 'sources' && request.method === 'PATCH') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const source = await notebooks.getSource(segments[5]!)
    if (!source || source.notebookId !== notebook.id) {
      sendProblem(response, 404, 'not_found', 'Notebook source not found')
      return true
    }
    const body = asObject(await ctx.readJsonBody(request))
    if (typeof body.isSelected !== 'boolean') {
      sendProblem(response, 400, 'invalid_isSelected', 'isSelected must be a boolean')
      return true
    }
    const updated = await notebooks.setSourceSelected(notebook.id, source.id, body.isSelected)
    sendJson(response, 200, updated)
    return true
  }

  // DELETE /api/v1/notebooks/:id/sources/:sourceId
  if (segments.length === 6 && segments[4] === 'sources' && request.method === 'DELETE') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const removed = await notebooks.deleteSource(notebook.id, segments[5]!)
    if (!removed) {
      sendProblem(response, 404, 'not_found', 'Notebook source not found')
      return true
    }
    sendJson(response, 200, { removed: true })
    return true
  }

  // GET /api/v1/notebooks/:id/chunks/:chunkId
  if (segments.length === 6 && segments[4] === 'chunks' && request.method === 'GET') {
    if (await ctx.denied('read', notebook.workspaceId, notebook.moduleId)) return true
    const chunk = await notebooks.getChunk(segments[5]!)
    if (!chunk || chunk.notebookId !== notebook.id) {
      sendProblem(response, 404, 'not_found', 'Chunk not found')
      return true
    }
    sendJson(response, 200, chunk)
    return true
  }

  // POST /api/v1/notebooks/:id/chat
  if (segments.length === 5 && segments[4] === 'chat' && request.method === 'POST') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const rawQuestion = body.question ?? body.body
    if (typeof rawQuestion !== 'string' || rawQuestion.trim().length === 0) {
      sendProblem(response, 400, 'missing_question', 'question is required')
      return true
    }
    const question = rawQuestion.trim()

    const userMessage = await notebooks.addMessage({
      notebookId: notebook.id,
      role: 'user',
      body: question,
      citations: [],
      createdBy: principal!.id
    })

    const [selectedChunks, linkedNotes] = await Promise.all([
      notebooks.listChunksForSelectedSources(notebook.id),
      notebooks.listNotes(notebook.id)
    ])

    const ai = await resolveAi(ctx, notebook)
    const synthesis = await synthesizeGroundedAnswerWithLlm({
      question,
      selectedChunks,
      linkedNotes,
      llmProvider: ai.llm,
      embeddingProvider: ai.embedding
    })
    if (ai.llm) {
      await recordAiEvent(ctx.store, {
        workspaceId: notebook.workspaceId,
        principalId: principal!.id,
        moduleId: notebook.moduleId,
        operation: 'notebook_chat',
        disclosure: ai.disclosure,
        mode: synthesis.mode,
        provider: synthesis.provider ?? ai.llm.kind,
        model: synthesis.model ?? ai.llm.model,
        usage: synthesis.usage,
        fallbackReason: synthesis.fallbackReason
      })
    }

    const assistantMessage = await notebooks.addMessage({
      notebookId: notebook.id,
      role: 'assistant',
      body: synthesis.answer,
      citations: synthesis.citations,
      createdBy: principal!.id
    })

    // Record citation timestamps on referenced note nodes
    if (ctx.notes && synthesis.citations.length > 0) {
      const chunkBySourceId = new Map(selectedChunks.map((c) => [c.sourceId, c]))
      const touchedNodeIds = new Set<string>()
      for (const cit of synthesis.citations) {
        const chunkMeta = chunkBySourceId.get(cit.sourceId)
        const sourceNodeId = chunkMeta?.sourceNodeId
        if (!sourceNodeId || touchedNodeIds.has(sourceNodeId)) continue
        touchedNodeIds.add(sourceNodeId)
        if (chunkMeta.sourceType === 'note' || chunkMeta.sourceType === 'note_promoted') {
          await ctx.notes.touchCited(sourceNodeId)
        } else {
          const node = await ctx.store.get(sourceNodeId)
          if (node?.type === 'note') await ctx.notes.touchCited(sourceNodeId)
        }
      }
    }

    sendJson(response, 201, {
      userMessage,
      assistantMessage,
      citations: synthesis.citations,
      mode: synthesis.mode,
      provider: synthesis.provider ?? null,
      model: synthesis.model ?? null,
      ...egressPayload(ai)
    })
    return true
  }

  // POST /api/v1/notebooks/:id/notes
  if (segments.length === 5 && segments[4] === 'notes' && request.method === 'POST') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const saved = await persistNotebookNote(ctx, {
      notebookId: notebook.id,
      workspaceId: notebook.workspaceId,
      projectId: notebook.projectId,
      moduleId: notebook.moduleId,
      principalId: principal!.id,
      originType: optString(body, 'originType') ?? 'ai_pinned',
      title: reqString(body, 'title'),
      body: reqString(body, 'body'),
      citations: parseCitations(body.citations)
    })
    sendJson(response, 201, saved)
    return true
  }

  // POST /api/v1/notebooks/:id/studio
  if (segments.length === 5 && segments[4] === 'studio' && request.method === 'POST') {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const kind = reqString(body, 'kind') as StudioArtifactKind
    if (!STUDIO_ARTIFACT_KINDS.includes(kind)) {
      sendProblem(
        response,
        400,
        'invalid_studio_kind',
        `kind must be one of ${STUDIO_ARTIFACT_KINDS.join(', ')}`
      )
      return true
    }

    const [allSources, selectedChunks] = await Promise.all([
      notebooks.listSources(notebook.id),
      notebooks.listChunksForSelectedSources(notebook.id)
    ])
    const selectedSources = allSources.filter((src) => src.isSelected)
    const ai = await resolveAi(ctx, notebook)
    const artifact = await generateStudioArtifactWithLlm({
      kind,
      selectedSources,
      selectedChunks,
      llmProvider: ai.llm
    })
    if (ai.llm) {
      await recordAiEvent(ctx.store, {
        workspaceId: notebook.workspaceId,
        principalId: principal!.id,
        moduleId: notebook.moduleId,
        operation: 'studio_artifact',
        disclosure: ai.disclosure,
        mode: artifact.mode,
        provider: artifact.provider ?? ai.llm.kind,
        model: artifact.model ?? ai.llm.model,
        usage: artifact.usage,
        fallbackReason: artifact.fallbackReason
      })
    }

    if (body.saveAsNote === false) {
      sendJson(response, 200, { ...artifact, ...egressPayload(ai) })
      return true
    }

    const saved = await persistNotebookNote(ctx, {
      notebookId: notebook.id,
      workspaceId: notebook.workspaceId,
      projectId: notebook.projectId,
      moduleId: notebook.moduleId,
      principalId: principal!.id,
      originType: `studio_${kind}`,
      title: artifact.title,
      body: artifact.body,
      citations: artifact.citations,
      synthesisMode: artifact.mode,
      synthesisProvider: artifact.provider ?? null,
      synthesisModel: artifact.model ?? null
    })
    sendJson(response, 201, { ...artifact, ...saved, ...egressPayload(ai) })
    return true
  }

  // POST /api/v1/notebooks/:id/notes/:noteId/promote
  if (
    segments.length === 7 &&
    segments[4] === 'notes' &&
    segments[6] === 'promote' &&
    request.method === 'POST'
  ) {
    if (await ctx.denied('write', notebook.workspaceId, notebook.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const publishToArchive = body.publishToArchive === true

    if (publishToArchive && principal!.kind !== 'human') {
      sendProblem(
        response,
        403,
        'human_approval_required',
        'Publishing a notebook note to the archive requires a human principal'
      )
      return true
    }

    const nbNote = await notebooks.getNote(segments[5]!)
    if (!nbNote || nbNote.notebookId !== notebook.id) {
      sendProblem(response, 404, 'not_found', 'Notebook note not found')
      return true
    }

    let confirmedDkgRef: string | null = null
    let archiveManifest: unknown = null
    if (publishToArchive) {
      if (!ctx.memory) {
        sendProblem(response, 503, 'memory_unavailable', 'DKG memory service is not configured')
        return true
      }
      if (!nbNote.noteNodeId) {
        sendProblem(response, 409, 'note_node_missing', 'Notebook note has no backing knowledge node to publish')
        return true
      }
      const noteNode = await ctx.store.get(nbNote.noteNodeId)
      if (!noteNode || noteNode.deletedAt !== null || noteNode.workspaceId !== notebook.workspaceId) {
        sendProblem(response, 409, 'node_deleted', 'Target note node is missing or deleted')
        return true
      }
      if (await ctx.denied('write', noteNode.workspaceId, noteNode.moduleId)) return true
      const revisions = await ctx.store.revisions(noteNode.id)
      const latest = revisions[0]
      if (!latest) {
        sendProblem(response, 404, 'revision_not_found', 'No revision found for note node')
        return true
      }

      const manifest = await ctx.memory.promoteToArchive(revisionRefForNode(noteNode, latest))
      if (manifest.state !== 'CONFIRMED' || !manifest.dkgRef) {
        sendJson(response, 502, {
          type: 'about:blank',
          title: 'Archive promotion failed',
          status: 502,
          code: 'archive_failed',
          manifest
        })
        return true
      }
      confirmedDkgRef = manifest.dkgRef
      archiveManifest = manifest
    }

    const indexed = await indexSourceContent(notebooks, {
      notebookId: notebook.id,
      workspaceId: notebook.workspaceId,
      sourceNodeId: nbNote.noteNodeId,
      sourceType: 'note_promoted',
      title: nbNote.title,
      dkgUal: confirmedDkgRef,
      rawContent: nbNote.body,
      isSelected: true,
      createdBy: principal!.id
    })

    const updatedNote = await notebooks.markNotePromoted(nbNote.id, indexed.source.id)

    if (publishToArchive && nbNote.noteNodeId && confirmedDkgRef) {
      const noteNode = await ctx.store.get(nbNote.noteNodeId)
      if (noteNode && noteNode.deletedAt === null) {
        await ctx.store.update({
          id: noteNode.id,
          expectedVersion: noteNode.version,
          authorPrincipalId: principal!.id,
          patch: { status: 'published', dkgRef: confirmedDkgRef }
        })
      }
      if (ctx.notes) {
        await ctx.notes.upsertProfile({
          nodeId: nbNote.noteNodeId,
          workspaceId: notebook.workspaceId,
          verificationStatus: 'dkg_verified',
          sourceType: nbNote.originType
        })
      }
      await ctx.publishLatest(ctx.bus, ctx.store, notebook.workspaceId)
    }

    sendJson(response, 201, {
      source: indexed.source,
      chunkCount: indexed.chunkCount,
      notebookNote: updatedNote,
      publishedToArchive: publishToArchive && Boolean(confirmedDkgRef),
      ...(confirmedDkgRef ? { dkgRef: confirmedDkgRef, manifest: archiveManifest } : {})
    })
    return true
  }

  return false
}
