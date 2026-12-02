// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createLedgerStore, createMemoryStore, createNodeStore, openSqliteDatabase } from '@opendkg/db'
import {
  HttpDkgV10Adapter,
  buildAckPayload,
  createPeerIdentity,
  manifestDigestFor,
  signAck
} from '@opendkg/dkg-memory'
import { doctor } from '../src/doctor.js'
import { setup } from '../src/onboard.js'
import { serve } from '../src/serve.js'
import { exportToFile, importFromFile } from '../src/transfer.js'

interface MockDkgRequest {
  method: string
  url: string
  authorization?: string
  body: Record<string, unknown> | null
}

interface MockDkgHandle {
  url: string
  requests: MockDkgRequest[]
  assets: Map<string, { assertion?: { public?: string[]; private?: string[] } }>
  archived: Map<string, { assertion?: { public?: string[]; private?: string[] } }>
  close(): Promise<void>
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (chunks.length === 0) return resolve(null)
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

async function startMockDkgServer(): Promise<MockDkgHandle> {
  const requests: MockDkgRequest[] = []
  const assets = new Map<string, { assertion?: { public?: string[]; private?: string[] } }>()
  const archived = new Map<string, { assertion?: { public?: string[]; private?: string[] } }>()

  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readJson(req)
      const url = req.url ?? '/'
      requests.push({
        method: req.method ?? 'GET',
        url,
        authorization: req.headers.authorization,
        body
      })

      if (req.method === 'POST' && url === '/v1/working-memory') {
        const revisionId = String(body?.revisionId)
        assets.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
        return sendJson(res, 200, { dkgRef: `wm://node/${revisionId}` })
      }

      if (req.method === 'POST' && url === '/v1/swm/share') {
        const revisionId = String(body?.revisionId)
        assets.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
        return sendJson(res, 200, { dkgRef: `swm://${String(body?.subgraph)}/${revisionId}` })
      }

      if (req.method === 'POST' && url === '/v1/archive/publish') {
        const revisionId = String(body?.revisionId)
        archived.set(revisionId, { assertion: body?.assertion as { public?: string[]; private?: string[] } })
        return sendJson(res, 200, { ual: `did:dkg:otp:2043/0xdeadbeef/${revisionId}` })
      }

      if (req.method === 'GET' && url.startsWith('/v1/assets/')) {
        const revisionId = decodeURIComponent(url.slice('/v1/assets/'.length))
        const found = assets.get(revisionId)
        if (!found) return sendJson(res, 404, { error: 'not_found' })
        return sendJson(res, 200, found)
      }

      if (req.method === 'GET' && url.startsWith('/v1/archive/')) {
        const revisionId = decodeURIComponent(url.slice('/v1/archive/'.length))
        const found = archived.get(revisionId)
        if (!found) return sendJson(res, 404, { error: 'not_found' })
        return sendJson(res, 200, found)
      }

      sendJson(res, 404, { error: 'unknown_route' })
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    assets,
    archived,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for async condition')
}

async function apiJson<T>(
  baseUrl: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const data = (await res.json()) as T
  return { status: res.status, data }
}

const workDir = mkdtempSync(joinPath(tmpdir(), 'opendkg-e2e-'))

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('Release 1 Killer Core Loop, Notebook & Backup/Restore E2E (#47)', () => {
  it('exercises core loop -> DKG V10 mock -> Ed25519 ACK -> notebook -> backup/restore parity', async () => {
    const sourceDbPath = joinPath(workDir, 'source.db')
    const restoredDbPath = joinPath(workDir, 'restored.db')
    const dumpPath = joinPath(workDir, 'backup.json')

    const mockDkg = await startMockDkgServer()
    const dkgAdapter = new HttpDkgV10Adapter({ baseUrl: mockDkg.url, apiKey: 'mock-dkg-key' })

    const setupResult = await setup({
      databaseUrl: sourceDbPath,
      workspaceName: 'E2E Core Loop',
      workspaceSlug: 'e2e-core-loop',
      adminName: 'Alice',
      projectName: 'Core',
      moduleName: 'Platform'
    })

    const workspaceId = setupResult.workspace.id
    const projectId = setupResult.project.id
    const moduleId = setupResult.module.id
    const humanId = setupResult.principal.id
    const humanToken = setupResult.token

    // Pin a workspace peer identity so SWM promotion enters QUEUED_FOR_PEER and accepts Ed25519 ACKs
    const peerA = createPeerIdentity('peer-a')
    const peerHandle = openSqliteDatabase(sourceDbPath)
    await createMemoryStore(peerHandle).savePeer({
      id: peerA.peerId,
      workspaceId,
      displayName: 'Peer A',
      publicKey: peerA.publicKeyPem,
      status: 'active',
      createdAt: new Date().toISOString(),
      rotatedAt: null
    })
    peerHandle.raw.close()

    const running = await serve({
      databaseUrl: sourceDbPath,
      host: '127.0.0.1',
      port: 0,
      dkgUrl: mockDkg.url,
      dkgApiKey: 'mock-dkg-key',
      // The mock DKG node above only implements the legacy /v1/* bridge routes.
      dkgApiMode: 'legacy',
      workerIntervalMs: 50
    })

    const wsUrl = running.url.replace(/^http/, 'ws') + `/api/v1/ws?workspaceId=${encodeURIComponent(workspaceId)}&since=0`
    const ws = new WebSocket(wsUrl, ['opendkg-v1', `bearer.${humanToken}`])
    const wsEvents: Array<{ type: string; event?: { type: string; nodeId: string | null } }> = []
    let wsReady = false
    ws.addEventListener('message', (msg) => {
      const parsed = JSON.parse(String(msg.data)) as { type: string; event?: { type: string; nodeId: string | null } }
      if (parsed.type === 'ready') wsReady = true
      else wsEvents.push(parsed)
    })

    try {
      await waitFor(async () => wsReady)

      const healthRes = await fetch(`${running.url}/healthz`)
      expect(healthRes.status).toBe(200)
      const readyRes = await fetch(`${running.url}/readyz`)
      expect(readyRes.status).toBe(200)

      // ------------------------------------------------------------------
      // (a) Core Loop: Idea -> Agent SWM context -> Task + Artifact -> Review
      //     -> Handoff Inbox -> Human Ack/Publish -> DKG V10 -> Signed ACK
      // ------------------------------------------------------------------
      const agentCreate = await apiJson<{ id: string }>(running.url, 'POST', '/api/v1/agents', humanToken, {
        workspaceId,
        moduleId,
        displayName: 'Core Loop Agent'
      })
      expect(agentCreate.status).toBe(201)
      const agentId = agentCreate.data.id

      const agentTokenRes = await apiJson<{ token: string }>(
        running.url,
        'POST',
        `/api/v1/agents/${agentId}/token`,
        humanToken,
        {}
      )
      expect(agentTokenRes.status).toBe(201)
      const agentToken = agentTokenRes.data.token

      // 1. Human creates Idea/Issue node
      const ideaRes = await apiJson<{ id: string; title: string; version: number }>(running.url, 'POST', '/api/v1/nodes', humanToken, {
        type: 'page',
        workspaceId,
        projectId,
        moduleId,
        key: 'ideas/provenance-loop',
        title: 'Idea: End-to-End Signed Provenance',
        body: '# Idea\n\nDeliver SWM context with Ed25519 peer ACKs and Knowledge Asset archive UALs.',
        status: 'draft'
      })
      expect(ideaRes.status).toBe(201)
      const ideaNode = ideaRes.data

      // Human-gated SWM (GHSA-3gpc-v75c-93pw): the draft revision is written to
      // local Working Memory only and must never be shared before human approval.
      const ideaDraftReceipt = await waitFor(async () => {
        const res = await apiJson<{
          items?: Array<{ revisionId: string; nodeId: string; tier: string; deliveryState: string }>
        }>(running.url, 'GET', `/api/v1/memory/receipts?workspaceId=${workspaceId}`, humanToken)
        if (res.status !== 200 || !res.data.items) return null
        return res.data.items.find((r) => r.nodeId === ideaNode.id) ?? null
      })
      expect(ideaDraftReceipt.tier).toBe('wm')
      expect(ideaDraftReceipt.deliveryState).toBe('LOCAL_ONLY')
      expect(mockDkg.requests.some((r) => r.url === '/v1/swm/share')).toBe(false)

      // Human explicitly approves the Idea -> outbox may now promote it to SWM
      const ideaApprove = await apiJson<{ status: string }>(
        running.url,
        'PATCH',
        `/api/v1/nodes/${ideaNode.id}`,
        humanToken,
        { status: 'approved' },
        { 'if-match': `"${ideaNode.version}"` }
      )
      expect(ideaApprove.status).toBe(200)
      expect(ideaApprove.data.status).toBe('approved')

      // Wait for real outbox worker (50ms) to publish the approved Idea to mock DKG WM + SWM
      const ideaReceipt = await waitFor(async () => {
        const res = await apiJson<{
          items?: Array<{ revisionId: string; nodeId: string; tier: string; deliveryState: string }>
        }>(running.url, 'GET', `/api/v1/memory/receipts?workspaceId=${workspaceId}`, humanToken)
        if (res.status !== 200 || !res.data.items) return null
        return res.data.items.find((r) => r.nodeId === ideaNode.id && r.tier === 'swm') ?? null
      })
      expect(ideaReceipt.deliveryState).toBe('QUEUED_FOR_PEER')
      expect(mockDkg.requests.some((r) => r.url === '/v1/working-memory' && r.authorization === 'Bearer mock-dkg-key')).toBe(
        true
      )
      expect(mockDkg.requests.some((r) => r.url === '/v1/swm/share')).toBe(true)

      // 2. Agent reads SWM context (via node read, provenance endpoint, and DKG V10 asset fetch)
      const ideaGet = await apiJson<{ id: string; body: string }>(
        running.url,
        'GET',
        `/api/v1/nodes/${ideaNode.id}`,
        agentToken
      )
      expect(ideaGet.status).toBe(200)
      expect(ideaGet.data.body).toContain('Ed25519 peer ACKs')

      const ideaProv = await apiJson<{ deliveryState: string; tier: string | null }>(
        running.url,
        'GET',
        `/api/v1/nodes/${ideaNode.id}/provenance`,
        agentToken
      )
      expect(ideaProv.status).toBe(200)
      expect(ideaProv.data.tier).toBe('swm')
      expect(ideaProv.data.deliveryState).toBe('QUEUED_FOR_PEER')

      const fetchedSwm = await dkgAdapter.fetch(ideaReceipt.revisionId)
      expect(fetchedSwm).not.toBeNull()
      expect(fetchedSwm!.content).toContain('ideas/provenance-loop')

      // 3. Agent creates sub-task, claims lease, creates artifact node, attaches link, transitions to awaiting_review
      const taskRes = await apiJson<{ id: string; status: string }>(
        running.url,
        'POST',
        '/api/v1/tasks',
        agentToken,
        {
          workspaceId,
          projectId,
          moduleId,
          title: 'Draft signed provenance specification',
          acceptanceCriteria: ['Artifact attached', 'Human review completed']
        }
      )
      expect(taskRes.status).toBe(201)
      const taskId = taskRes.data.id

      const linkToIdea = await apiJson<{ id: string }>(
        running.url,
        'POST',
        `/api/v1/nodes/${taskId}/links`,
        agentToken,
        { toNodeId: ideaNode.id, relation: 'implements' }
      )
      expect(linkToIdea.status).toBe(201)

      const claimRes = await apiJson<{ id: string; status: string; leaseOwner: string | null }>(
        running.url,
        'POST',
        `/api/v1/tasks/${taskId}/claim`,
        agentToken,
        {}
      )
      expect(claimRes.status).toBe(200)
      expect(claimRes.data.status).toBe('in_progress')
      expect(claimRes.data.leaseOwner).toBe(agentId)

      const artifactRes = await apiJson<{ id: string; key: string; version: number }>(
        running.url,
        'POST',
        '/api/v1/nodes',
        agentToken,
        {
          type: 'page',
          workspaceId,
          projectId,
          moduleId,
          key: 'specs/signed-provenance',
          title: 'Signed Provenance Specification',
          body: '# Signed Provenance Spec\n\nEvery SWM share is verified by an Ed25519 peer ACK and sealed to DKG archive.',
          status: 'draft',
          causeNodeId: taskId
        }
      )
      expect(artifactRes.status).toBe(201)
      const artifactNode = artifactRes.data

      const attachArtifact = await apiJson<{ id: string }>(
        running.url,
        'POST',
        `/api/v1/nodes/${taskId}/links`,
        agentToken,
        { toNodeId: artifactNode.id, relation: 'produced' }
      )
      expect(attachArtifact.status).toBe(201)

      // Transition task to review state (`awaiting_review` in @opendkg/agents lifecycle)
      const toReview = await apiJson<{ status: string }>(
        running.url,
        'POST',
        `/api/v1/tasks/${taskId}/transition`,
        agentToken,
        { to: 'awaiting_review' }
      )
      expect(toReview.status).toBe(200)
      expect(toReview.data.status).toBe('awaiting_review')

      // 4. Agent sends structured handoff to human Inbox
      const handoffRes = await apiJson<{ id: string; status: string }>(
        running.url,
        'POST',
        '/api/v1/handoffs',
        agentToken,
        {
          workspaceId,
          projectId,
          moduleId,
          toPrincipalId: humanId,
          summary: 'Signed provenance spec drafted and ready for human review',
          nextSteps: ['Review artifact specs/signed-provenance', 'Publish knowledge node to DKG archive'],
          taskId,
          artifacts: [artifactNode.id]
        }
      )
      expect(handoffRes.status).toBe(201)
      const handoffId = handoffRes.data.id

      // 5. Human reads Inbox, acknowledges handoff, completes review, and publishes knowledge node
      const inboxRes = await apiJson<{ items: Array<{ id: string; status: string; meta: Record<string, unknown> }> }>(
        running.url,
        'GET',
        `/api/v1/inbox?workspaceId=${workspaceId}`,
        humanToken
      )
      expect(inboxRes.status).toBe(200)
      expect(inboxRes.data.items.some((item) => item.id === handoffId)).toBe(true)

      const ackHandoff = await apiJson<{ status: string }>(
        running.url,
        'POST',
        `/api/v1/handoffs/${handoffId}/ack`,
        humanToken,
        {}
      )
      expect(ackHandoff.status).toBe(200)
      expect(ackHandoff.data.status).toBe('acknowledged')

      const completeTask = await apiJson<{ status: string }>(
        running.url,
        'POST',
        `/api/v1/tasks/${taskId}/transition`,
        humanToken,
        { to: 'done' }
      )
      expect(completeTask.status).toBe(200)
      expect(completeTask.data.status).toBe('done')

      const closeHandoff = await apiJson<{ status: string }>(
        running.url,
        'POST',
        `/api/v1/handoffs/${handoffId}/close`,
        humanToken,
        {}
      )
      expect(closeHandoff.status).toBe(200)
      expect(closeHandoff.data.status).toBe('closed')

      // Agent-authored draft artifact must not reach SWM until a human approves it
      const artifactReceipts = await apiJson<{ items: Array<{ nodeId: string; tier: string }> }>(
        running.url,
        'GET',
        `/api/v1/memory/receipts?workspaceId=${workspaceId}`,
        humanToken
      )
      expect(artifactReceipts.data.items.some((r) => r.nodeId === artifactNode.id && r.tier === 'swm')).toBe(false)

      // Agent cannot self-approve the artifact
      const agentApproveBlocked = await apiJson<{ code: string }>(
        running.url,
        'PATCH',
        `/api/v1/nodes/${artifactNode.id}`,
        agentToken,
        { status: 'approved' },
        { 'if-match': `"${artifactNode.version}"` }
      )
      expect(agentApproveBlocked.status).toBe(403)
      expect(agentApproveBlocked.data.code).toBe('human_approval_required')

      // Human completes review and approves the artifact
      const artifactApprove = await apiJson<{ status: string }>(
        running.url,
        'PATCH',
        `/api/v1/nodes/${artifactNode.id}`,
        humanToken,
        { status: 'approved' },
        { 'if-match': `"${artifactNode.version}"` }
      )
      expect(artifactApprove.status).toBe(200)
      expect(artifactApprove.data.status).toBe('approved')

      // Ensure outbox worker has published the approved artifact revision to WM + SWM before archive publish
      const artifactReceipt = await waitFor(async () => {
        const res = await apiJson<{
          items: Array<{
            revisionId: string
            nodeId: string
            tier: string
            subgraph: string
            contentHash: string
            deliveryState: string
          }>
        }>(running.url, 'GET', `/api/v1/memory/receipts?workspaceId=${workspaceId}`, humanToken)
        return res.data.items.find((r) => r.nodeId === artifactNode.id && r.tier === 'swm') ?? null
      })
      expect(artifactReceipt.deliveryState).toBe('QUEUED_FOR_PEER')

      // Agent is blocked by human-approval gate on /publish
      const agentPublishBlocked = await apiJson<{ code: string }>(
        running.url,
        'POST',
        `/api/v1/nodes/${artifactNode.id}/publish`,
        agentToken
      )
      expect(agentPublishBlocked.status).toBe(403)
      expect(agentPublishBlocked.data.code).toBe('human_approval_required')

      // Human publishes artifactNode -> Archive via HttpDkgV10Adapter -> mock DKG /v1/archive/publish
      const publishRes = await apiJson<{
        manifest: { state: string; dkgRef: string; revisionId: string }
        node: { id: string; dkgRef: string | null }
      }>(running.url, 'POST', `/api/v1/nodes/${artifactNode.id}/publish`, humanToken)
      expect(publishRes.status).toBe(200)
      expect(publishRes.data.manifest.state).toBe('CONFIRMED')
      const expectedUal = `did:dkg:otp:2043/0xdeadbeef/${artifactReceipt.revisionId}`
      expect(publishRes.data.manifest.dkgRef).toBe(expectedUal)
      expect(publishRes.data.node.dkgRef).toBe(expectedUal)
      expect(mockDkg.archived.has(artifactReceipt.revisionId)).toBe(true)

      // 6. Peer sends Ed25519 Signed ACK to POST /api/v1/memory/acks -> DELIVERED_ACKED
      const ackPayload = buildAckPayload({
        revisionId: artifactReceipt.revisionId,
        contentHash: artifactReceipt.contentHash,
        subgraph: artifactReceipt.subgraph,
        identity: peerA
      })
      const signedAck = signAck(peerA, ackPayload)

      const ackIngestRes = await apiJson<{ status: string; receipt: { deliveryState: string } }>(
        running.url,
        'POST',
        '/api/v1/memory/acks',
        humanToken,
        signedAck
      )
      expect(ackIngestRes.status).toBe(200)
      expect(ackIngestRes.data.status).toBe('accepted')
      expect(ackIngestRes.data.receipt.deliveryState).toBe('DELIVERED_ACKED')

      // 7. Verify ledger chain integrity & node provenance (UAL + manifestDigest + verified ACK receipt)
      const ledgerVerifyRes = await apiJson<{
        workspaceId: string
        valid: boolean
        checkedCount: number
        brokenAtSeq: number | null
        reason: string | null
      }>(running.url, 'GET', `/api/v1/ledger/verify?workspaceId=${workspaceId}`, humanToken)
      expect(ledgerVerifyRes.status).toBe(200)
      expect(ledgerVerifyRes.data.valid).toBe(true)
      expect(ledgerVerifyRes.data.checkedCount).toBeGreaterThan(0)
      expect(ledgerVerifyRes.data.brokenAtSeq).toBeNull()
      expect(ledgerVerifyRes.data.reason).toBeNull()

      const expectedManifestDigest = manifestDigestFor(
        artifactReceipt.revisionId,
        artifactReceipt.contentHash,
        artifactReceipt.subgraph
      )
      const provRes = await apiJson<{
        nodeId: string
        dkgRef: string | null
        deliveryState: string
        fidelity: string
        archiveState: string | null
        manifestDigest: string | null
        acks: Array<{
          id: string
          revisionId: string
          peerId: string
          contentHash: string
          signature: string
          verified: boolean
        }>
      }>(running.url, 'GET', `/api/v1/nodes/${artifactNode.id}/provenance`, humanToken)
      expect(provRes.status).toBe(200)
      expect(provRes.data.dkgRef).toBe(expectedUal)
      expect(provRes.data.deliveryState).toBe('DELIVERED_ACKED')
      expect(provRes.data.fidelity).toBe('confirmed')
      expect(provRes.data.archiveState).toBe('CONFIRMED')
      expect(provRes.data.manifestDigest).toBe(expectedManifestDigest)
      expect(provRes.data.acks).toHaveLength(1)
      expect(provRes.data.acks[0]).toMatchObject({
        revisionId: artifactReceipt.revisionId,
        peerId: peerA.peerId,
        contentHash: artifactReceipt.contentHash,
        signature: signedAck.signature,
        verified: true
      })

      // WebSocket received live audit events during the core loop
      await waitFor(async () => wsEvents.some((e) => e.event?.nodeId === artifactNode.id))

      // ------------------------------------------------------------------
      // (b) AI Notebook workflow: create -> index source -> grounded chat [1]
      //     -> Pin to Note (ai_pinned) -> Promote to Source (note_promoted)
      //     -> verify promoted source indexed & usable in grounded chat
      // ------------------------------------------------------------------
      const nbRes = await apiJson<{ id: string }>(running.url, 'POST', '/api/v1/notebooks', humanToken, {
        workspaceId,
        projectId,
        moduleId,
        title: 'Release 1 Provenance Notebook'
      })
      expect(nbRes.status).toBe(201)
      const notebookId = nbRes.data.id

      const srcRes = await apiJson<{
        source: { id: string; syncStatus: string }
        chunkCount: number
      }>(running.url, 'POST', `/api/v1/notebooks/${notebookId}/sources`, humanToken, {
        sourceNodeId: artifactNode.id
      })
      expect(srcRes.status).toBe(201)
      expect(srcRes.data.source.syncStatus).toBe('indexed')
      expect(srcRes.data.chunkCount).toBeGreaterThanOrEqual(1)
      const initialSourceId = srcRes.data.source.id

      const chat1Res = await apiJson<{
        assistantMessage: { body: string }
        citations: Array<{ marker: number; sourceId: string; chunkId: string; quote: string }>
      }>(running.url, 'POST', `/api/v1/notebooks/${notebookId}/chat`, humanToken, {
        question: 'How is an SWM share verified and sealed to the DKG archive?'
      })
      expect(chat1Res.status).toBe(201)
      expect(chat1Res.data.citations.length).toBeGreaterThanOrEqual(1)
      expect(chat1Res.data.citations[0]!.marker).toBe(1)
      expect(chat1Res.data.citations[0]!.sourceId).toBe(initialSourceId)
      expect(chat1Res.data.assistantMessage.body).toContain('[1]')

      const chunkRes = await apiJson<{ id: string; content: string }>(
        running.url,
        'GET',
        `/api/v1/notebooks/${notebookId}/chunks/${chat1Res.data.citations[0]!.chunkId}`,
        humanToken
      )
      expect(chunkRes.status).toBe(200)
      expect(chunkRes.data.content).toContain('Ed25519 peer ACK')

      // Pin answer to Note with origin_type: 'ai_pinned'
      const pinRes = await apiJson<{
        notebookNote: { id: string; originType: string; noteNodeId: string | null }
        node: { id: string; type: string }
      }>(running.url, 'POST', `/api/v1/notebooks/${notebookId}/notes`, humanToken, {
        title: 'Pinned Provenance Rule',
        body: '# Pinned Provenance Rule\n\nDeterministic manifest digests bind revision hashes to Ed25519 peer receipts.',
        originType: 'ai_pinned',
        citations: chat1Res.data.citations
      })
      expect(pinRes.status).toBe(201)
      expect(pinRes.data.notebookNote.originType).toBe('ai_pinned')
      expect(pinRes.data.node.type).toBe('note')

      // Promote Note to Source (`source_type: 'note_promoted'`)
      const promoteRes = await apiJson<{
        source: { id: string; sourceType: string; syncStatus: string }
        chunkCount: number
        notebookNote: { promotedSourceId: string | null }
      }>(
        running.url,
        'POST',
        `/api/v1/notebooks/${notebookId}/notes/${pinRes.data.notebookNote.id}/promote`,
        humanToken,
        { publishToArchive: false }
      )
      expect(promoteRes.status).toBe(201)
      expect(promoteRes.data.source.sourceType).toBe('note_promoted')
      expect(promoteRes.data.source.syncStatus).toBe('indexed')
      expect(promoteRes.data.chunkCount).toBeGreaterThanOrEqual(1)
      expect(promoteRes.data.notebookNote.promotedSourceId).toBe(promoteRes.data.source.id)
      const promotedSourceId = promoteRes.data.source.id

      // Deselect the initial source so grounded chat relies exclusively on the promoted note source
      const deselectRes = await apiJson<{ isSelected: boolean }>(
        running.url,
        'PATCH',
        `/api/v1/notebooks/${notebookId}/sources/${initialSourceId}`,
        humanToken,
        { isSelected: false }
      )
      expect(deselectRes.status).toBe(200)
      expect(deselectRes.data.isSelected).toBe(false)

      const chat2Res = await apiJson<{
        assistantMessage: { body: string }
        citations: Array<{ marker: number; sourceId: string; chunkId: string; quote: string }>
      }>(running.url, 'POST', `/api/v1/notebooks/${notebookId}/chat`, humanToken, {
        question: 'What binds revision hashes to Ed25519 peer receipts?'
      })
      expect(chat2Res.status).toBe(201)
      expect(chat2Res.data.citations).toHaveLength(1)
      expect(chat2Res.data.citations[0]!.marker).toBe(1)
      expect(chat2Res.data.citations[0]!.sourceId).toBe(promotedSourceId)
      expect(chat2Res.data.assistantMessage.body).toContain('[1]')
      expect(chat2Res.data.assistantMessage.body).toContain('manifest digests')
    } finally {
      ws.close()
      await running.close()
      await mockDkg.close()
    }

    // ------------------------------------------------------------------
    // (c) Automated backup & restore drill:
    //     exportToFile() -> fresh SQLite importFromFile() -> doctor()
    //     -> verify exact parity of nodes, revisions, ledger events, and hash chain
    // ------------------------------------------------------------------
    const exported = await exportToFile(sourceDbPath, dumpPath)
    expect(exported.rows).toBeGreaterThan(0)

    const imported = await importFromFile(restoredDbPath, dumpPath)
    expect(imported.rows).toBe(exported.rows)

    const report = await doctor(restoredDbPath)
    expect(report.ok).toBe(true)
    expect(report.database.dialect).toBe('sqlite')
    expect(report.database.migrations).toBeGreaterThan(0)
    expect(report.database.workspaces).toBe(1)
    expect(report.database.tables).toEqual(
      expect.arrayContaining(['nodes', 'node_revisions', 'events', 'memory_receipts', 'peer_acks', 'notebooks'])
    )

    const srcDb = openSqliteDatabase(sourceDbPath)
    const dstDb = openSqliteDatabase(restoredDbPath)
    try {
      const srcNodes = await createNodeStore(srcDb).list({ workspaceId, includeDeleted: true, limit: 500 })
      const dstNodes = await createNodeStore(dstDb).list({ workspaceId, includeDeleted: true, limit: 500 })
      expect(dstNodes).toEqual(srcNodes)

      const srcNodeStore = createNodeStore(srcDb)
      const dstNodeStore = createNodeStore(dstDb)
      for (const node of srcNodes) {
        const srcRevs = await srcNodeStore.revisions(node.id)
        const dstRevs = await dstNodeStore.revisions(node.id)
        expect(dstRevs).toEqual(srcRevs)
      }

      const srcLedger = createLedgerStore(srcDb)
      const dstLedger = createLedgerStore(dstDb)
      const srcEvents = await srcLedger.events({ workspaceId, limit: 500 })
      const dstEvents = await dstLedger.events({ workspaceId, limit: 500 })
      expect(dstEvents).toEqual(srcEvents)

      const srcVerify = await srcLedger.verifyChain(workspaceId)
      const dstVerify = await dstLedger.verifyChain(workspaceId)
      expect(srcVerify.valid).toBe(true)
      expect(dstVerify).toEqual(srcVerify)
      expect(dstVerify.checkedCount).toBe(srcEvents.length)
    } finally {
      srcDb.raw.close()
      dstDb.raw.close()
    }
  })
})
