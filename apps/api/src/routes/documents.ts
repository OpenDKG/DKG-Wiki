// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { canonicalJson } from '@opendkg/core'
import {
  DuplicateDocumentError,
  normalizeFolderPath,
  type ArchiveManifestRow,
  type DocumentSearchMode,
  type DocumentStore,
  type MemoryStore,
  type NodeStore,
  type PrincipalRow,
  type ProposalRow,
  type ProposalStore
} from '@opendkg/db'
import type { MemoryService } from '@opendkg/dkg-memory'
import type { Action } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'
import {
  ExtractionSecurityError,
  extractDocumentContent,
  inferMimeType,
  wrapUntrustedDocumentContent
} from '../extractors.js'
import { chunkSourceMarkdown, computeLocalEmbedding } from '../notebook-engine.js'
import {
  FileTooLargeError,
  StoragePathError,
  contentAddressedKey,
  sha256BufferHex,
  type ObjectStorage
} from '../storage.js'
import { revisionRefForNode } from './memory.js'

export interface DocumentRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly proposals: ProposalStore
  readonly documents?: DocumentStore
  readonly storage?: ObjectStorage
  readonly memory?: MemoryService
  readonly memoryStore?: MemoryStore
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
}

const inFlightExtractionApprovals = new Set<string>()

interface ParsedUploadPayload {
  workspaceId?: string
  projectId?: string
  moduleId?: string | null
  folderPath?: string
  filename?: string
  title?: string
  mimeType?: string
  buffer: Buffer
}

async function readRequestBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      throw new FileTooLargeError(size, maxBytes)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function parseMultipartFormData(body: Buffer, contentType: string): {
  fields: Record<string, string>
  file?: { filename: string; contentType: string; data: Buffer }
} {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]
  if (!boundary) {
    throw new Error('invalid_multipart_boundary')
  }

  const delim = Buffer.from(`--${boundary}`)
  const fields: Record<string, string> = {}
  let file: { filename: string; contentType: string; data: Buffer } | undefined

  let pos = body.indexOf(delim)
  while (pos !== -1) {
    const afterDelim = pos + delim.length
    if (body.subarray(afterDelim, afterDelim + 2).equals(Buffer.from('--'))) break
    let partStart = afterDelim
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) partStart += 2
    else if (body[partStart] === 0x0a) partStart += 1

    const nextPos = body.indexOf(delim, partStart)
    if (nextPos === -1) break

    let partEnd = nextPos
    if (body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) partEnd -= 2
    else if (body[partEnd - 1] === 0x0a) partEnd -= 1

    const part = body.subarray(partStart, partEnd)
    let headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    let sepLen = 4
    if (headerEnd === -1) {
      headerEnd = part.indexOf(Buffer.from('\n\n'))
      sepLen = 2
    }
    if (headerEnd !== -1) {
      const headersText = part.subarray(0, headerEnd).toString('utf8')
      const content = part.subarray(headerEnd + sepLen)
      const nameMatch = /\bname="([^"]+)"/i.exec(headersText)
      const filenameMatch = /\bfilename="([^"]*)"/i.exec(headersText)
      const ctMatch = /^content-type:\s*([^\r\n]+)/im.exec(headersText)
      const fieldName = nameMatch?.[1]
      if (fieldName) {
        if (filenameMatch) {
          file = {
            filename: filenameMatch[1] || 'upload.bin',
            contentType: ctMatch?.[1]?.trim() || 'application/octet-stream',
            data: Buffer.from(content)
          }
        } else {
          fields[fieldName] = content.toString('utf8')
        }
      }
    }

    pos = nextPos
  }

  return { fields, file }
}

async function parseUploadRequest(
  request: IncomingMessage,
  maxFileBytes: number
): Promise<ParsedUploadPayload> {
  const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
  const maxBody = maxFileBytes + Math.ceil(maxFileBytes * 0.4) + 256 * 1024
  const raw = await readRequestBuffer(request, maxBody)

  if (contentType.startsWith('multipart/form-data')) {
    const parsed = parseMultipartFormData(raw, String(request.headers['content-type'] ?? ''))
    if (!parsed.file) throw new Error('missing_file')
    if (parsed.file.data.length > maxFileBytes) {
      throw new FileTooLargeError(parsed.file.data.length, maxFileBytes)
    }
    return {
      workspaceId: parsed.fields.workspaceId,
      projectId: parsed.fields.projectId,
      moduleId: parsed.fields.moduleId ? parsed.fields.moduleId : null,
      folderPath: parsed.fields.folderPath,
      filename: parsed.fields.filename || parsed.file.filename,
      title: parsed.fields.title,
      mimeType: parsed.fields.mimeType || parsed.file.contentType,
      buffer: parsed.file.data
    }
  }

  if (raw.length === 0) throw new Error('missing_file')
  const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }

  let buffer: Buffer
  if (typeof body.contentBase64 === 'string') {
    buffer = Buffer.from(body.contentBase64, 'base64')
  } else if (typeof body.contentText === 'string') {
    buffer = Buffer.from(body.contentText, 'utf8')
  } else {
    throw new Error('missing_content')
  }

  if (buffer.length > maxFileBytes) {
    throw new FileTooLargeError(buffer.length, maxFileBytes)
  }

  return {
    workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
    projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
    moduleId: typeof body.moduleId === 'string' && body.moduleId.length > 0 ? body.moduleId : null,
    folderPath: typeof body.folderPath === 'string' ? body.folderPath : undefined,
    filename: typeof body.filename === 'string' ? body.filename : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
    buffer
  }
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop()?.trim() ?? ''
  if (base.length === 0 || base === '.' || base === '..' || base.includes('\0')) {
    throw new Error('invalid_filename')
  }
  return base
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

const ACTIVE_OR_HTML_MIME_PREFIXES = ['text/html', 'application/xhtml', 'image/svg+xml', 'application/javascript']
const ALLOWED_EXTRACTION_TARGET_TYPES = new Set(['page', 'note', 'decision'])
const PUBLISHED_STATUSES = new Set(['published', 'approved', 'archived'])

function isUnsafeInlineMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase()
  return ACTIVE_OR_HTML_MIME_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

/** Handle `/api/v1/documents...` routes. Returns `true` if a response was sent. */
export async function handleDocumentRoutes(ctx: DocumentRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, proposals, documents, storage, sendJson, sendProblem } =
    ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'documents') return false

  if (!documents || !storage) {
    sendProblem(response, 503, 'not_configured', 'Document pipeline is not configured')
    return true
  }

  // GET /api/v1/documents/search
  if (segments.length === 4 && segments[3] === 'search' && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    const q = url.searchParams.get('q')
    if (!workspaceId || !q || q.trim().length === 0) {
      sendProblem(response, 400, 'missing_query', 'workspaceId and q are required')
      return true
    }
    const rawMode = url.searchParams.get('mode') ?? 'hybrid'
    if (rawMode !== 'hybrid' && rawMode !== 'fts' && rawMode !== 'semantic') {
      sendProblem(response, 400, 'invalid_mode', 'mode must be hybrid, fts, or semantic')
      return true
    }
    const scope = await ctx.resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
    if (!scope.ok) return true

    const rawLimit = Number(url.searchParams.get('limit') ?? '20')
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20

    const items = await documents.searchChunks({
      workspaceId,
      moduleId: scope.moduleId,
      allowedModuleIds: scope.allowedModuleIds,
      q: q.trim(),
      queryEmbedding: computeLocalEmbedding(q.trim()),
      mode: rawMode as DocumentSearchMode,
      limit
    })
    sendJson(response, 200, { items })
    return true
  }

  // GET /api/v1/documents/extractions
  if (segments.length === 4 && segments[3] === 'extractions' && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    const scope = await ctx.resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
    if (!scope.ok) return true

    const rawStatus = url.searchParams.get('status')
    if (rawStatus && rawStatus !== 'pending' && rawStatus !== 'approved' && rawStatus !== 'rejected') {
      sendProblem(response, 400, 'invalid_status', 'status must be pending, approved, or rejected')
      return true
    }

    const items = await documents.listExtractions({
      workspaceId,
      documentId: url.searchParams.get('documentId') ?? undefined,
      status: (rawStatus ?? undefined) as 'pending' | 'approved' | 'rejected' | undefined,
      moduleId: scope.moduleId,
      allowedModuleIds: scope.allowedModuleIds
    })
    sendJson(response, 200, { items })
    return true
  }

  // POST /api/v1/documents/extractions/:id/approve | reject
  if (
    segments.length === 6 &&
    segments[3] === 'extractions' &&
    (segments[5] === 'approve' || segments[5] === 'reject') &&
    request.method === 'POST'
  ) {
    const extraction = await documents.getExtraction(segments[4]!)
    if (!extraction) {
      sendProblem(response, 404, 'not_found', 'Document extraction not found')
      return true
    }
    if (await ctx.denied('write', extraction.workspaceId, extraction.moduleId)) return true

    if (!principal || principal.kind !== 'human') {
      sendProblem(
        response,
        403,
        'human_approval_required',
        'Only a human may approve or reject a document extraction'
      )
      return true
    }
    if (extraction.status !== 'pending' || inFlightExtractionApprovals.has(extraction.id)) {
      sendProblem(response, 409, 'extraction_closed', 'Extraction has already been decided')
      return true
    }

    inFlightExtractionApprovals.add(extraction.id)
    try {
      const body = asObject(await ctx.readJsonBody(request))
      const note = typeof body.note === 'string' ? body.note : null

      if (segments[5] === 'reject') {
        const updated = await documents.decideExtraction({
          id: extraction.id,
          status: 'rejected',
          decidedBy: principal.id,
          decisionNote: note
        })
        if (!updated) {
          sendProblem(response, 409, 'extraction_closed', 'Extraction has already been decided')
          return true
        }
        let decidedProposal: ProposalRow | null = null
        if (extraction.proposalId) {
          decidedProposal = await proposals.decide(extraction.proposalId, 'rejected', principal.id, note)
        }
        sendJson(response, 200, { extraction: updated, proposal: decidedProposal })
        return true
      }

      // Approve path: fail-closed validation & optional Archive publish BEFORE mutating DB/SWM
      const doc = await documents.getDocument(extraction.documentId)
      if (!doc) {
        sendProblem(response, 404, 'not_found', 'Source document not found')
        return true
      }

      const approvedTitle =
        typeof body.title === 'string' && body.title.trim().length > 0 ? body.title.trim() : extraction.proposedTitle
      const approvedBody = typeof body.body === 'string' ? body.body : extraction.proposedBody

      const rawTargetType = body.targetType !== undefined ? body.targetType : extraction.targetType
      if (typeof rawTargetType !== 'string' || !ALLOWED_EXTRACTION_TARGET_TYPES.has(rawTargetType)) {
        sendProblem(response, 400, 'invalid_target_type', 'targetType must be one of page, note, decision')
        return true
      }
      const targetType = rawTargetType as 'page' | 'note' | 'decision'
      const publishToArchive = body.publishToArchive === true
      if (publishToArchive && !ctx.memory) {
        sendProblem(response, 503, 'memory_unavailable', 'DKG memory service is not configured')
        return true
      }

      const explicitTargetNodeId =
        typeof body.targetNodeId === 'string' && body.targetNodeId.length > 0
          ? body.targetNodeId
          : extraction.targetNodeId

      let linkedProposal: ProposalRow | null = null
      if (extraction.proposalId) {
        linkedProposal = await proposals.get(extraction.proposalId)
        if (!linkedProposal || linkedProposal.status !== 'open') {
          sendProblem(response, 409, 'proposal_closed', 'Linked proposal is no longer open')
          return true
        }
        if (explicitTargetNodeId && linkedProposal.nodeId !== explicitTargetNodeId) {
          sendProblem(
            response,
            409,
            'proposal_target_mismatch',
            'Approval targetNodeId does not match the staged proposal target'
          )
          return true
        }
        const anchorNode = await store.get(linkedProposal.nodeId)
        if (!anchorNode || anchorNode.deletedAt !== null || anchorNode.workspaceId !== doc.workspaceId) {
          sendProblem(response, 404, 'not_found', 'Proposal target node not found')
          return true
        }
        if (anchorNode.version !== linkedProposal.baseVersion) {
          sendProblem(
            response,
            409,
            'stale_proposal',
            'Target node changed since this extraction proposal was staged'
          )
          return true
        }
      }

      let targetNode: NodeEnvelope | null = null
      if (explicitTargetNodeId) {
        targetNode = await store.get(explicitTargetNodeId)
        if (!targetNode || targetNode.deletedAt !== null) {
          sendProblem(response, 404, 'not_found', 'Target node not found')
          return true
        }
        if (targetNode.workspaceId !== doc.workspaceId) {
          sendProblem(response, 403, 'cross_workspace_target', 'Cannot promote into another workspace')
          return true
        }
        if (await ctx.denied('write', targetNode.workspaceId, targetNode.moduleId)) return true
        if (!ALLOWED_EXTRACTION_TARGET_TYPES.has(targetNode.type) || targetNode.status === 'archived') {
          sendProblem(
            response,
            409,
            'proposal_target_mismatch',
            'Extraction target node type or archived status cannot be updated'
          )
          return true
        }
        if (body.targetType !== undefined && body.targetType !== targetNode.type) {
          sendProblem(response, 409, 'proposal_target_mismatch', 'targetType does not match existing target node type')
          return true
        }
        if (!linkedProposal && PUBLISHED_STATUSES.has(targetNode.status)) {
          sendProblem(
            response,
            409,
            'proposal_target_mismatch',
            'Published target nodes require an open proposal bound to baseVersion'
          )
          return true
        }
        if (typeof body.baseVersion === 'number' && body.baseVersion !== targetNode.version) {
          sendProblem(response, 409, 'version_conflict', 'Target node version changed since review started')
          return true
        }
      }

      // 1. Fail-closed Archive publication BEFORE claiming proposals/extractions or mutating nodes/SWM
      let confirmedManifest: ArchiveManifestRow | null = null
      if (publishToArchive && ctx.memory) {
        const preRevisionId = `extraction-archive:${extraction.id}:${randomUUID()}`
        const preTargetNodeId = targetNode?.id ?? `pending-node:${extraction.id}`
        const subgraph = doc.moduleId ? `module/${doc.moduleId}` : `workspace/${doc.workspaceId}`
        const manifest = await ctx.memory.promoteToArchive({
          revisionId: preRevisionId,
          nodeId: preTargetNodeId,
          workspaceId: doc.workspaceId,
          subgraph,
          content: canonicalJson({
            title: approvedTitle,
            body: approvedBody,
            documentId: doc.id,
            extractionId: extraction.id
          })
        })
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
        confirmedManifest = manifest

        if (targetNode) {
          const freshTarget = await store.get(targetNode.id)
          const expectedVer = linkedProposal ? linkedProposal.baseVersion : targetNode.version
          if (!freshTarget || freshTarget.deletedAt !== null || freshTarget.version !== expectedVer) {
            sendProblem(
              response,
              409,
              'stale_proposal',
              'Target node changed while publishing extraction to archive'
            )
            return true
          }
        }
      }

      // 2. Atomically claim proposal & extraction BEFORE mutating nodes
      let decidedProposal: ProposalRow | null = null
      if (extraction.proposalId) {
        decidedProposal = await proposals.decide(extraction.proposalId, 'accepted', principal.id, note)
        if (!decidedProposal) {
          sendProblem(response, 409, 'proposal_closed', 'Linked proposal is no longer open')
          return true
        }
      }

      let updatedExtraction = await documents.decideExtraction({
        id: extraction.id,
        status: 'approved',
        decidedBy: principal.id,
        decisionNote: note,
        promotedNodeId: targetNode?.id ?? null
      })
      if (!updatedExtraction) {
        sendProblem(response, 409, 'extraction_closed', 'Extraction has already been decided')
        return true
      }

      // 3. Apply node creation or update
      let promotedNode: NodeEnvelope
      if (targetNode) {
        const expectedVersion = linkedProposal ? linkedProposal.baseVersion : targetNode.version
        promotedNode = await store.update({
          id: targetNode.id,
          expectedVersion,
          authorPrincipalId: principal.id,
          patch: {
            title: approvedTitle,
            body: approvedBody,
            ...(confirmedManifest?.dkgRef
              ? { status: 'published', dkgRef: confirmedManifest.dkgRef }
              : {})
          }
        })
      } else {
        promotedNode = await store.create({
          type: targetType,
          workspaceId: doc.workspaceId,
          projectId: doc.projectId,
          moduleId: doc.moduleId,
          key: `${targetType}/doc-${doc.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`,
          title: approvedTitle,
          body: approvedBody,
          status: confirmedManifest?.dkgRef ? 'published' : targetType === 'note' ? 'active' : 'draft',
          createdBy: principal.id,
          meta: {
            documentId: doc.id,
            extractionId: extraction.id,
            versionNumber: extraction.versionNumber,
            trust: 'human_approved'
          }
        })
        if (confirmedManifest?.dkgRef) {
          promotedNode = await store.update({
            id: promotedNode.id,
            expectedVersion: promotedNode.version,
            authorPrincipalId: principal.id,
            patch: { status: 'published', dkgRef: confirmedManifest.dkgRef }
          })
        }
        if (doc.fileNodeId) {
          await store.link({
            fromNodeId: doc.fileNodeId,
            toNodeId: promotedNode.id,
            relation: 'produced',
            createdBy: principal.id
          })
        }
        updatedExtraction =
          (await documents.setExtractionPromotedNode(extraction.id, promotedNode.id)) ?? updatedExtraction
      }

      // 4. Promote revision into WM/SWM & bind Archive manifest receipt if published
      let swmPromoted = false
      const archivePromoted = Boolean(confirmedManifest?.dkgRef)
      if (ctx.memory) {
        const revisions = await store.revisions(promotedNode.id)
        const latest = revisions[0]
        if (latest) {
          const ref = revisionRefForNode(promotedNode, latest)
          const wmReceipt = await ctx.memory.putWM(ref)
          const peers = await ctx.memory.listActivePeers(promotedNode.workspaceId)
          await ctx.memory.promoteToSWM(
            ref,
            peers.map((p) => p.id)
          )
          swmPromoted = true

          if (confirmedManifest?.dkgRef && ctx.memoryStore) {
            await ctx.memoryStore.saveManifest({
              revisionId: latest.id,
              nodeId: promotedNode.id,
              workspaceId: promotedNode.workspaceId,
              contentHash: wmReceipt.contentHash,
              state: 'CONFIRMED',
              dkgRef: confirmedManifest.dkgRef,
              createdAt: confirmedManifest.createdAt,
              confirmedAt: confirmedManifest.confirmedAt ?? new Date().toISOString()
            })
          }
        }
      }

      await ctx.publishLatest(ctx.bus, store, doc.workspaceId)
      sendJson(response, 200, {
        extraction: updatedExtraction,
        node: promotedNode,
        proposal: decidedProposal,
        swmPromoted,
        archivePromoted
      })
      return true
    } finally {
      inFlightExtractionApprovals.delete(extraction.id)
    }
  }

  // GET /api/v1/documents
  if (segments.length === 3 && request.method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    const scope = await ctx.resolveReadableScope(workspaceId, url.searchParams.get('moduleId'))
    if (!scope.ok) return true

    const folderPath = url.searchParams.get('folderPath') ?? undefined
    const q = url.searchParams.get('q') ?? undefined
    const rawLimit = Number(url.searchParams.get('limit') ?? '100')
    const rawOffset = Number(url.searchParams.get('offset') ?? '0')
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0

    const [items, folders] = await Promise.all([
      documents.listDocuments({
        workspaceId,
        moduleId: scope.moduleId,
        allowedModuleIds: scope.allowedModuleIds,
        folderPath,
        q,
        limit,
        offset
      }),
      documents.listFolders(workspaceId, scope.moduleId, scope.allowedModuleIds)
    ])
    sendJson(response, 200, { items, folders })
    return true
  }

  // POST /api/v1/documents (upload)
  if (segments.length === 3 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    let upload: ParsedUploadPayload
    try {
      upload = await parseUploadRequest(request, storage.maxFileBytes)
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        sendProblem(response, 413, 'file_too_large', 'Uploaded file exceeds maximum allowed size', err.message)
        return true
      }
      throw err
    }

    const workspaceId = upload.workspaceId?.trim()
    const projectId = upload.projectId?.trim()
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspaceId', 'workspaceId is required')
      return true
    }
    if (!projectId) {
      sendProblem(response, 400, 'missing_projectId', 'projectId is required')
      return true
    }

    const moduleId = upload.moduleId ?? null
    if (await ctx.denied('write', workspaceId, moduleId)) return true
    if (!(await ctx.verifyHierarchy(workspaceId, projectId, moduleId))) return true

    const filename = sanitizeFilename(upload.filename ?? 'document.txt')
    const folderPath = normalizeFolderPath(upload.folderPath)
    const mimeType = inferMimeType(filename, upload.mimeType)

    let extracted
    try {
      extracted = await extractDocumentContent({
        buffer: upload.buffer,
        mimeType,
        filename
      })
    } catch (err) {
      if (err instanceof ExtractionSecurityError) {
        sendProblem(response, 422, err.code, 'Unsafe or invalid document payload', err.message)
        return true
      }
      throw err
    }

    const sha256 = sha256BufferHex(upload.buffer)
    const objectKey = contentAddressedKey(sha256)
    await storage.put(objectKey, upload.buffer, mimeType)

    const fileNode = await store.create({
      type: 'file',
      workspaceId,
      projectId,
      moduleId,
      key: `file/${randomUUID()}`,
      title: upload.title?.trim() || filename,
      body: '',
      status: 'indexed',
      createdBy: principal.id,
      meta: {
        filename,
        folderPath,
        mimeType,
        sha256,
        byteSize: upload.buffer.length,
        trust: 'untrusted'
      }
    })

    let created: Awaited<ReturnType<DocumentStore['createDocument']>>
    try {
      created = await documents.createDocument({
        workspaceId,
        projectId,
        moduleId,
        fileNodeId: fileNode.id,
        folderPath,
        filename,
        title: upload.title?.trim() || filename,
        mimeType,
        objectKey,
        sha256,
        byteSize: upload.buffer.length,
        extractedText: extracted.text,
        preview: extracted.preview,
        extractionStatus: 'indexed',
        metadata: extracted.metadata,
        createdBy: principal.id
      })
    } catch (err) {
      if (err instanceof DuplicateDocumentError) {
        sendProblem(response, 409, 'duplicate_document', 'Document already exists at this folder path', err.message)
        return true
      }
      throw err
    }

    const rawChunks = extracted.text.trim().length > 0 ? chunkSourceMarkdown(extracted.text) : []
    const storedChunks = await documents.replaceChunks({
      documentId: created.document.id,
      versionNumber: created.version.versionNumber,
      workspaceId,
      moduleId,
      chunks: rawChunks
    })

    await ctx.publishLatest(ctx.bus, store, workspaceId)
    sendJson(response, 201, {
      document: created.document,
      version: created.version,
      chunkCount: storedChunks.length,
      metadata: extracted.metadata
    })
    return true
  }

  if (segments.length < 4) return false

  const doc = await documents.getDocument(segments[3]!)
  if (!doc) {
    sendProblem(response, 404, 'not_found', 'Document not found')
    return true
  }

  // GET /api/v1/documents/:id
  if (segments.length === 4 && request.method === 'GET') {
    if (await ctx.denied('read', doc.workspaceId, doc.moduleId)) return true
    const [versions, extractions] = await Promise.all([
      documents.listVersions(doc.id),
      documents.listExtractions({ workspaceId: doc.workspaceId, documentId: doc.id })
    ])
    sendJson(response, 200, { document: doc, versions, extractions })
    return true
  }

  // DELETE /api/v1/documents/:id
  if (segments.length === 4 && request.method === 'DELETE') {
    if (await ctx.denied('write', doc.workspaceId, doc.moduleId)) return true
    const versions = await documents.listVersions(doc.id)
    const removed = await documents.softDeleteDocument(doc.id, principal!.id)
    if (!removed) {
      sendProblem(response, 404, 'not_found', 'Document not found')
      return true
    }
    // Remove unreferenced object blobs if no remaining document_versions point to them
    for (const ver of versions) {
      const refs = await documents.countObjectRefs(ver.objectKey)
      if (refs === 0) {
        await storage.delete(ver.objectKey).catch(() => false)
      }
    }
    sendJson(response, 200, { removed: true, document: removed })
    return true
  }

  // POST /api/v1/documents/:id/versions
  if (segments.length === 5 && segments[4] === 'versions' && request.method === 'POST') {
    if (await ctx.denied('write', doc.workspaceId, doc.moduleId)) return true
    let upload: ParsedUploadPayload
    try {
      upload = await parseUploadRequest(request, storage.maxFileBytes)
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        sendProblem(response, 413, 'file_too_large', 'Uploaded file exceeds maximum allowed size', err.message)
        return true
      }
      throw err
    }

    const filename = upload.filename ? sanitizeFilename(upload.filename) : doc.filename
    const mimeType = inferMimeType(filename, upload.mimeType ?? doc.mimeType)

    let extracted
    try {
      extracted = await extractDocumentContent({
        buffer: upload.buffer,
        mimeType,
        filename,
        documentId: doc.id
      })
    } catch (err) {
      if (err instanceof ExtractionSecurityError) {
        sendProblem(response, 422, err.code, 'Unsafe or invalid document payload', err.message)
        return true
      }
      throw err
    }

    const sha256 = sha256BufferHex(upload.buffer)
    const objectKey = contentAddressedKey(sha256)
    await storage.put(objectKey, upload.buffer, mimeType)

    const updated = await documents.addVersion({
      documentId: doc.id,
      objectKey,
      sha256,
      byteSize: upload.buffer.length,
      mimeType,
      extractedText: extracted.text,
      preview: extracted.preview,
      extractionStatus: 'indexed',
      extractionError: null,
      metadata: extracted.metadata,
      createdBy: principal!.id
    })
    if (!updated) {
      sendProblem(response, 404, 'not_found', 'Document not found')
      return true
    }

    const rawChunks = extracted.text.trim().length > 0 ? chunkSourceMarkdown(extracted.text) : []
    const storedChunks = await documents.replaceChunks({
      documentId: doc.id,
      versionNumber: updated.version.versionNumber,
      workspaceId: doc.workspaceId,
      moduleId: doc.moduleId,
      chunks: rawChunks
    })

    sendJson(response, 201, {
      document: updated.document,
      version: updated.version,
      chunkCount: storedChunks.length
    })
    return true
  }

  // GET /api/v1/documents/:id/content
  if (segments.length === 5 && segments[4] === 'content' && request.method === 'GET') {
    if (await ctx.denied('read', doc.workspaceId, doc.moduleId)) return true
    const rawVer = url.searchParams.get('version')
    const verNum = rawVer ? Number(rawVer) : doc.currentVersion
    if (!Number.isInteger(verNum) || verNum < 1) {
      sendProblem(response, 400, 'invalid_version', 'version must be a positive integer')
      return true
    }
    const version = await documents.getVersion(doc.id, verNum)
    if (!version) {
      sendProblem(response, 404, 'not_found', 'Document version not found')
      return true
    }

    let bytes: Buffer | null
    try {
      bytes = await storage.get(version.objectKey)
    } catch (err) {
      if (err instanceof StoragePathError) {
        sendProblem(response, 400, 'invalid_storage_key', err.message)
        return true
      }
      throw err
    }
    if (!bytes) {
      sendProblem(response, 404, 'blob_not_found', 'Document binary object not found in storage')
      return true
    }

    const forceDownload = url.searchParams.get('download') === '1' || isUnsafeInlineMime(version.mimeType)
    const safeName = doc.filename.replace(/["\r\n]/g, '_')
    response.writeHead(200, {
      'content-type': version.mimeType,
      'content-length': bytes.length,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=60',
      'content-disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${safeName}"`
    })
    response.end(bytes)
    return true
  }

  // GET /api/v1/documents/:id/preview
  if (segments.length === 5 && segments[4] === 'preview' && request.method === 'GET') {
    if (await ctx.denied('read', doc.workspaceId, doc.moduleId)) return true
    const rawVer = url.searchParams.get('version')
    const verNum = rawVer ? Number(rawVer) : doc.currentVersion
    if (!Number.isInteger(verNum) || verNum < 1) {
      sendProblem(response, 400, 'invalid_version', 'version must be a positive integer')
      return true
    }
    const version = await documents.getVersion(doc.id, verNum)
    if (!version) {
      sendProblem(response, 404, 'not_found', 'Document version not found')
      return true
    }

    const framedText = wrapUntrustedDocumentContent(version.extractedText, {
      documentId: doc.id,
      filename: doc.filename,
      mimeType: version.mimeType
    })
    sendJson(response, 200, {
      document: doc,
      version,
      preview: version.preview,
      framedText,
      trust: 'untrusted'
    })
    return true
  }

  // POST /api/v1/documents/:id/extract (staging extraction + pending proposal; never writes SWM/Archive)
  if (segments.length === 5 && segments[4] === 'extract' && request.method === 'POST') {
    if (await ctx.denied('write', doc.workspaceId, doc.moduleId)) return true
    const body = asObject(await ctx.readJsonBody(request))
    const verNum =
      typeof body.versionNumber === 'number' && Number.isInteger(body.versionNumber)
        ? body.versionNumber
        : doc.currentVersion
    const version = await documents.getVersion(doc.id, verNum)
    if (!version) {
      sendProblem(response, 404, 'not_found', 'Document version not found')
      return true
    }

    if (
      body.targetType !== undefined &&
      (typeof body.targetType !== 'string' || !ALLOWED_EXTRACTION_TARGET_TYPES.has(body.targetType))
    ) {
      sendProblem(response, 400, 'invalid_target_type', 'targetType must be one of page, note, decision')
      return true
    }
    const targetNodeId =
      typeof body.targetNodeId === 'string' && body.targetNodeId.length > 0 ? body.targetNodeId : null
    let existingTargetType: 'page' | 'note' | 'decision' | null = null
    if (targetNodeId) {
      const targetNode = await store.get(targetNodeId)
      if (!targetNode || targetNode.deletedAt !== null || targetNode.workspaceId !== doc.workspaceId) {
        sendProblem(response, 404, 'not_found', 'Target node not found in workspace')
        return true
      }
      if (!ALLOWED_EXTRACTION_TARGET_TYPES.has(targetNode.type) || targetNode.status === 'archived') {
        sendProblem(
          response,
          409,
          'proposal_target_mismatch',
          'Extraction target node type or archived status cannot be targeted'
        )
        return true
      }
      if (await ctx.denied('write', targetNode.workspaceId, targetNode.moduleId)) return true
      if (body.targetType !== undefined && body.targetType !== targetNode.type) {
        sendProblem(response, 409, 'proposal_target_mismatch', 'targetType does not match existing target node type')
        return true
      }
      existingTargetType = targetNode.type as 'page' | 'note' | 'decision'
    }
    const targetType = (body.targetType ?? existingTargetType ?? 'page') as 'page' | 'note' | 'decision'

    const proposedTitle =
      typeof body.title === 'string' && body.title.trim().length > 0 ? body.title.trim() : doc.title
    const proposedBody = version.extractedText
    const framedContent = wrapUntrustedDocumentContent(proposedBody, {
      documentId: doc.id,
      filename: doc.filename,
      mimeType: version.mimeType
    })
    const summary =
      typeof body.summary === 'string' && body.summary.trim().length > 0
        ? body.summary.trim()
        : `Extracted content from ${doc.filename} (v${version.versionNumber}) awaiting human review`

    // Only create a formal proposal when targeting an existing knowledge node (never anchor on doc.fileNodeId).
    let proposal: ProposalRow | null = null
    if (targetNodeId) {
      const anchorNode = await store.get(targetNodeId)
      if (anchorNode) {
        proposal = await proposals.create({
          nodeId: anchorNode.id,
          workspaceId: doc.workspaceId,
          baseVersion: anchorNode.version,
          body: proposedBody,
          summary,
          authorPrincipalId: principal!.id
        })
      }
    }

    const extraction = await documents.createExtraction({
      documentId: doc.id,
      versionNumber: version.versionNumber,
      workspaceId: doc.workspaceId,
      moduleId: doc.moduleId,
      proposalId: proposal?.id ?? null,
      targetNodeId,
      targetType,
      proposedTitle,
      proposedBody,
      framedContent,
      trust: 'untrusted',
      createdBy: principal!.id
    })

    sendJson(response, 201, { extraction, proposal })
    return true
  }

  return false
}
