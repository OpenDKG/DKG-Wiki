// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  DuplicateLinkError,
  DuplicateMembershipError,
  DuplicateNodeKeyError,
  NodeDeletedError,
  ProposalClosedError,
  StaleProposalError,
  VersionConflictError,
  createGithubStore,
  createIdentityStore,
  createLedgerStore,
  createMemoryStore,
  createNotebookStore,
  createNoteStore,
  createProposalStore,
  createTaskStore,
  createTeamStore,
  eventHash,
  type NodeStore
} from '../src/index.js'
import { pgFixture, sqliteFixture, type Fixture } from './fixtures.js'

function suite(name: string, make: () => Promise<Fixture>): void {
  describe(name, () => {
    let fixture: Fixture
    let store: NodeStore

    beforeAll(async () => {
      fixture = await make()
      store = fixture.store
    })

    afterAll(async () => {
      await fixture.close()
    })

    beforeEach(async () => {
      await fixture.reset()
    })

    const page = (overrides: Record<string, unknown> = {}) => {
      const scope = fixture.scope()
      return store.create({
        type: 'page',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'onboarding/getting-started',
        title: 'Getting started',
        status: 'draft',
        createdBy: scope.principalId,
        ...overrides
      })
    }

    const task = () => {
      const scope = fixture.scope()
      return store.create({
        type: 'task',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'task-1',
        title: 'Write the page',
        status: 'in_progress',
        createdBy: scope.principalId
      })
    }

    it('creates a node with its first revision, an audit event and outbox rows', async () => {
      const node = await page()
      expect(node.version).toBe(1)

      const revisions = await store.revisions(node.id)
      expect(revisions).toHaveLength(1)
      expect(revisions[0]!.diff).toBeNull()

      const events = await store.events(fixture.scope().workspaceId)
      expect(events).toHaveLength(1)
      expect(events[0]!.type).toBe('node.created')
      expect(events[0]!.seq).toBe(1)
      expect(events[0]!.prevHash).toBeNull()

      const outbox = await store.outbox(fixture.scope().workspaceId)
      expect(outbox.map((item) => item.consumer).sort()).toEqual([
        'ledger.rollup',
        'memory.publish',
        'search.index'
      ])
      expect(outbox.every((item) => item.state === 'pending')).toBe(true)
    })

    it('refuses a duplicate key inside the same workspace and type', async () => {
      await page()
      await expect(page()).rejects.toBeInstanceOf(DuplicateNodeKeyError)
    })

    it('finds a node by id and by scope key', async () => {
      const node = await page()
      expect((await store.get(node.id))?.title).toBe('Getting started')
      const scope = fixture.scope()
      expect((await store.getByKey(scope.workspaceId, 'page', 'onboarding/getting-started'))?.id).toBe(
        node.id
      )
      expect(await store.getByKey(scope.workspaceId, 'page', 'missing')).toBeNull()
    })

    it('updates with optimistic concurrency and appends to the audit chain', async () => {
      const node = await page()
      const updated = await store.update({
        id: node.id,
        expectedVersion: 1,
        authorPrincipalId: fixture.scope().principalId,
        patch: { title: 'Welcome' }
      })

      expect(updated.version).toBe(2)
      expect(updated.title).toBe('Welcome')

      const revisions = await store.revisions(node.id)
      expect(revisions).toHaveLength(2)
      expect(revisions[0]!.diff).toEqual({ title: { from: 'Getting started', to: 'Welcome' } })

      const events = await store.events(fixture.scope().workspaceId)
      expect(events.map((event) => event.type)).toEqual(['node.created', 'node.updated'])
      expect(events[1]!.prevHash).toBe(events[0]!.hash)
    })

    it('rejects a stale write', async () => {
      const node = await page()
      await store.update({
        id: node.id,
        expectedVersion: 1,
        authorPrincipalId: fixture.scope().principalId,
        patch: { title: 'Welcome' }
      })

      await expect(
        store.update({
          id: node.id,
          expectedVersion: 1,
          authorPrincipalId: fixture.scope().principalId,
          patch: { title: 'Stale' }
        })
      ).rejects.toBeInstanceOf(VersionConflictError)
    })

    it('soft deletes without losing history', async () => {
      const node = await page()
      const deleted = await store.remove({
        id: node.id,
        expectedVersion: 1,
        authorPrincipalId: fixture.scope().principalId
      })

      expect(deleted.deletedAt).not.toBeNull()
      expect(await store.list({ workspaceId: fixture.scope().workspaceId })).toHaveLength(0)
      expect(await store.list({ workspaceId: fixture.scope().workspaceId, includeDeleted: true })).toHaveLength(1)
      expect(await store.revisions(node.id)).toHaveLength(2)
    })

    it('lists by type and module', async () => {
      await page({ key: 'a', title: 'A' })
      await page({ key: 'b', title: 'B' })
      await task()

      const scope = fixture.scope()
      expect(await store.list({ workspaceId: scope.workspaceId, type: 'page' })).toHaveLength(2)
      expect(await store.list({ workspaceId: scope.workspaceId, type: 'task' })).toHaveLength(1)
      expect(await store.list({ workspaceId: scope.workspaceId, moduleId: 'nope' })).toHaveLength(0)
    })

    it('links two nodes in both directions and records the event', async () => {
      const node = await page()
      const work = await task()

      await store.link({
        fromNodeId: work.id,
        toNodeId: node.id,
        relation: 'implements',
        createdBy: fixture.scope().principalId
      })

      expect((await store.links(node.id)).incoming).toHaveLength(1)
      expect((await store.links(work.id)).outgoing).toHaveLength(1)
      expect((await store.links(node.id)).incoming[0]!.relation).toBe('implements')

      const events = await store.events(fixture.scope().workspaceId)
      expect(events.at(-1)!.type).toBe('node.linked')
    })

    it('records the cause of a change', async () => {
      const node = await page()
      const work = await task()

      await store.update({
        id: node.id,
        expectedVersion: 1,
        authorPrincipalId: fixture.scope().principalId,
        causeNodeId: work.id,
        patch: { status: 'published' }
      })

      expect((await store.revisions(node.id))[0]!.causeNodeId).toBe(work.id)
    })

    it('finds nodes by keyword, keeps scope and follows renames', async () => {
      const created = await page({ key: 'a', title: 'Deployment checklist' })
      await page({ key: 'b', title: 'Onboarding guide' })
      const scope = fixture.scope()

      const found = await store.search({ workspaceId: scope.workspaceId, q: 'deployment' })
      expect(found.map((node) => node.title)).toEqual(['Deployment checklist'])
      expect(await store.search({ workspaceId: 'other', q: 'deployment' })).toHaveLength(0)

      await store.update({
        id: created.id,
        expectedVersion: 1,
        authorPrincipalId: scope.principalId,
        patch: { title: 'Release checklist' }
      })

      expect(await store.search({ workspaceId: scope.workspaceId, q: 'deployment' })).toHaveLength(0)
      expect(await store.search({ workspaceId: scope.workspaceId, q: 'release' })).toHaveLength(1)

      await store.remove({ id: created.id, expectedVersion: 2, authorPrincipalId: scope.principalId })
      expect(await store.search({ workspaceId: scope.workspaceId, q: 'release' })).toHaveLength(0)
    })

    it('filters search by moduleId and paginates eventsAfter', async () => {
      const scope = fixture.scope()
      const scoped = await page({ key: 'scoped', title: 'Alpha gateway', moduleId: scope.moduleId })
      await page({ key: 'unscoped', title: 'Alpha root', moduleId: null })

      const onlyModule = await store.search({
        workspaceId: scope.workspaceId,
        moduleId: scope.moduleId,
        q: 'alpha'
      })
      expect(onlyModule.map((node) => node.id)).toEqual([scoped.id])

      const allowedOnly = await store.search({
        workspaceId: scope.workspaceId,
        allowedModuleIds: [scope.moduleId],
        q: 'alpha'
      })
      expect(allowedOnly.map((node) => node.id)).toEqual([scoped.id])
      expect(
        await store.search({
          workspaceId: scope.workspaceId,
          allowedModuleIds: [],
          q: 'alpha'
        })
      ).toEqual([])

      await store.update({
        id: scoped.id,
        expectedVersion: 1,
        authorPrincipalId: scope.principalId,
        patch: { title: 'Alpha gateway v2' }
      })
      const afterFirst = await store.eventsAfter(scope.workspaceId, 1, 1)
      expect(afterFirst.map((event) => event.seq)).toEqual([2])
      const afterSecond = await store.eventsAfter(scope.workspaceId, 2, 10)
      expect(afterSecond.map((event) => event.seq)).toEqual([3])

      const identity = createIdentityStore(fixture.handle)
      const otherMod = await identity.createModule({
        projectId: scope.projectId,
        slug: 'other-search-mod',
        name: 'Other Search Mod'
      })
      const otherScoped = await page({ key: 'other-scoped', title: 'Alpha beta', moduleId: otherMod.id })

      const secondModuleOnly = await store.search({
        workspaceId: scope.workspaceId,
        allowedModuleIds: [otherMod.id],
        q: 'alpha'
      })
      expect(secondModuleOnly.map((node) => node.id)).toEqual([otherScoped.id])

      const bothModules = await store.search({
        workspaceId: scope.workspaceId,
        allowedModuleIds: [scope.moduleId, otherMod.id],
        q: 'alpha'
      })
      expect(bothModules.map((node) => node.id).sort()).toEqual([scoped.id, otherScoped.id].sort())
    })

    it('leases, completes and retries outbox work', async () => {
      await page()
      const scope = fixture.scope()

      const first = await store.claimOutbox({ leaseOwner: 'worker-1', limit: 2 })
      expect(first).toHaveLength(2)
      expect(await store.claimOutbox({ leaseOwner: 'worker-2', limit: 2 })).toHaveLength(1)

      await store.completeOutbox(first[0]!.id)
      const done = (await store.outbox(scope.workspaceId)).find((item) => item.id === first[0]!.id)!
      expect(done.state).toBe('done')

      expect(await store.failOutbox({ id: first[1]!.id, error: 'boom' })).toBe('retried')
      const retried = (await store.outbox(scope.workspaceId)).find((item) => item.id === first[1]!.id)!
      expect(retried.state).toBe('pending')
      expect(retried.attempts).toBe(1)

      for (let attempt = 0; attempt < 4; attempt += 1) {
        await store.failOutbox({ id: first[1]!.id, error: 'again' })
      }
      const failed = (await store.outbox(scope.workspaceId)).find((item) => item.id === first[1]!.id)!
      expect(failed.state).toBe('failed')
      expect(failed.attempts).toBe(5)
    })

    it('keeps the audit chain verifiable', async () => {
      const node = await page()
      await store.update({
        id: node.id,
        expectedVersion: 1,
        authorPrincipalId: fixture.scope().principalId,
        patch: { title: 'One' }
      })
      await store.update({
        id: node.id,
        expectedVersion: 2,
        authorPrincipalId: fixture.scope().principalId,
        patch: { title: 'Two' }
      })

      const events = await store.events(fixture.scope().workspaceId)
      expect(events).toHaveLength(3)

      let previous: string | null = null
      for (const event of events) {
        expect(event.prevHash).toBe(previous)
        expect(event.hash).toBe(
          eventHash({
            workspaceId: event.workspaceId,
            seq: event.seq,
            type: event.type,
            principalId: event.principalId,
            nodeId: event.nodeId,
            payload: event.payload,
            prevHash: event.prevHash,
            createdAt: event.createdAt
          })
        )
        previous = event.hash
      }
    })

    it('records body/key diffs, rejects deleted mutations & duplicate links, filters/paginates in SQL, and accepts proposals atomically', async () => {
      const scope = fixture.scope()
      const mod2 = await createIdentityStore(fixture.handle).createModule({
        projectId: scope.projectId,
        slug: 'ui',
        name: 'UI'
      })

      const p1 = await page({ key: 'p1', body: 'hello', meta: { pinned: true, tag: 'a' } })
      const p2 = await page({ key: 'p2', body: 'world', moduleId: mod2.id, meta: { pinned: false } })
      const unscoped = await page({ key: 'p3', body: 'root', moduleId: null, meta: { pinned: true } })

      const updated = await store.update({
        id: p1.id,
        expectedVersion: 1,
        authorPrincipalId: scope.principalId,
        patch: { key: 'p1-renamed', body: 'hello v2' }
      })
      const revs = await store.revisions(p1.id)
      expect(revs[0]!.diff).toMatchObject({
        key: { from: 'p1', to: 'p1-renamed' },
        body: { from: 'hello', to: 'hello v2' }
      })

      await store.link({
        fromNodeId: updated.id,
        toNodeId: p2.id,
        relation: 'references',
        createdBy: scope.principalId
      })
      await expect(
        store.link({
          fromNodeId: updated.id,
          toNodeId: p2.id,
          relation: 'references',
          createdBy: scope.principalId
        })
      ).rejects.toBeInstanceOf(DuplicateLinkError)
      expect(await store.unlink(updated.id, p2.id, 'references')).toBe(true)
      expect(await store.unlink(updated.id, p2.id, 'references')).toBe(false)

      // SQL metaEquals, allowedModuleIds, excludeStatus, pagination
      const onlyPinned = await store.list({
        workspaceId: scope.workspaceId,
        type: 'page',
        metaEquals: { pinned: true }
      })
      expect(onlyPinned.map((n) => n.id).sort()).toEqual([unscoped.id, p1.id].sort())

      const scopedOnly = await store.list({
        workspaceId: scope.workspaceId,
        type: 'page',
        allowedModuleIds: [scope.moduleId]
      })
      expect(scopedOnly.map((n) => n.id)).toEqual([p1.id])
      expect(await store.list({ workspaceId: scope.workspaceId, allowedModuleIds: [] })).toEqual([])

      // Atomic proposal acceptance
      const proposals = createProposalStore(fixture.handle)
      const prop = await proposals.create({
        nodeId: p1.id,
        workspaceId: scope.workspaceId,
        baseVersion: 2,
        body: 'proposed v3',
        summary: 'improve copy',
        authorPrincipalId: scope.principalId
      })
      const accepted = await store.acceptProposal({
        proposalId: prop.id,
        decidedBy: scope.principalId,
        note: 'looks good'
      })
      expect(accepted.node.version).toBe(3)
      expect(accepted.node.body).toBe('proposed v3')
      expect(accepted.proposal.status).toBe('accepted')
      await expect(
        store.acceptProposal({ proposalId: prop.id, decidedBy: scope.principalId })
      ).rejects.toBeInstanceOf(ProposalClosedError)

      const staleProp = await proposals.create({
        nodeId: p1.id,
        workspaceId: scope.workspaceId,
        baseVersion: 2,
        body: 'stale',
        authorPrincipalId: scope.principalId
      })
      await expect(
        store.acceptProposal({ proposalId: staleProp.id, decidedBy: scope.principalId })
      ).rejects.toBeInstanceOf(StaleProposalError)

      // Soft-delete prevents further updates or deletions
      const deleted = await store.remove({
        id: p2.id,
        expectedVersion: 1,
        authorPrincipalId: scope.principalId
      })
      expect(deleted.deletedAt).not.toBeNull()
      await expect(
        store.update({
          id: p2.id,
          expectedVersion: 2,
          authorPrincipalId: scope.principalId,
          patch: { title: 'zombie' }
        })
      ).rejects.toBeInstanceOf(NodeDeletedError)
      await expect(
        store.remove({
          id: p2.id,
          expectedVersion: 2,
          authorPrincipalId: scope.principalId
        })
      ).rejects.toBeInstanceOf(NodeDeletedError)
    })

    it('provides dual-dialect parity for Identity, Team, Memory, Proposal, Task, Github, and Ledger stores', async () => {
      const scope = fixture.scope()
      const identity = createIdentityStore(fixture.handle)
      const teams = createTeamStore(fixture.handle)
      const memory = createMemoryStore(fixture.handle)
      const proposalStore = createProposalStore(fixture.handle)
      const taskStore = createTaskStore(fixture.handle)
      const githubStore = createGithubStore(fixture.handle)
      const ledgerStore = createLedgerStore(fixture.handle)

      // IdentityStore
      const alice = await identity.createPrincipal({
        kind: 'human',
        displayName: 'Alice',
        capabilities: ['read']
      })
      const bob = await identity.createPrincipal({
        kind: 'agent',
        displayName: 'BobBot',
        ownerPrincipalId: alice.id,
        capabilities: ['task.transition']
      })
      expect((await identity.getPrincipal(bob.id))?.ownerPrincipalId).toBe(alice.id)
      await identity.createMembership({ workspaceId: scope.workspaceId, principalId: alice.id, role: 'member' })
      await expect(
        identity.createMembership({ workspaceId: scope.workspaceId, principalId: alice.id, role: 'member' })
      ).rejects.toBeInstanceOf(DuplicateMembershipError)
      const tok = await identity.createToken({
        principalId: alice.id,
        tokenHash: 'hash-alice',
        label: 'primary'
      })
      expect((await identity.findToken('hash-alice'))?.principalId).toBe(alice.id)
      await identity.revokeToken(tok.id)
      expect((await identity.findToken('hash-alice'))?.revokedAt).not.toBeNull()
      await identity.revokePrincipal(bob.id)
      expect((await identity.getPrincipal(bob.id))?.status).toBe('revoked')

      // TeamStore
      expect((await teams.listMembers(scope.workspaceId)).some((m) => m.principalId === alice.id)).toBe(true)
      const inv = await teams.createInvitation({
        workspaceId: scope.workspaceId,
        role: 'viewer',
        tokenHash: 'inv-hash-1',
        label: 'guest',
        createdBy: scope.principalId,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })
      expect((await teams.findInvitation('inv-hash-1'))?.id).toBe(inv.id)
      const bob2 = await identity.createPrincipal({ kind: 'human', displayName: 'BobHuman' })
      expect((await teams.acceptInvitation(inv.id, bob2.id))?.acceptedBy).toBe(bob2.id)
      expect(await teams.acceptInvitation(inv.id, bob2.id)).toBeNull()
      await teams.upsertSummary({
        moduleId: scope.moduleId,
        workspaceId: scope.workspaceId,
        summary: 'healthy',
        updatedBy: scope.principalId
      })
      expect((await teams.listSummaries(scope.workspaceId))[0]?.summary).toBe('healthy')

      // MemoryStore
      const now = new Date().toISOString()
      await memory.savePeer({
        id: 'peer-1',
        workspaceId: scope.workspaceId,
        displayName: 'Peer 1',
        publicKey: 'pk-1',
        status: 'active',
        createdAt: now,
        rotatedAt: null
      })
      expect((await memory.getPeer(scope.workspaceId, 'peer-1'))?.publicKey).toBe('pk-1')
      const node = await page({ key: 'mem-page' })
      const revId = (await store.revisions(node.id))[0]!.id
      await memory.saveReceipt({
        revisionId: revId,
        nodeId: node.id,
        workspaceId: scope.workspaceId,
        tier: 'swm',
        subgraph: 'ws/mod',
        contentHash: 'sha256:abc',
        dkgRef: null,
        localState: 'written',
        deliveryState: 'QUEUED_FOR_PEER',
        peerSet: ['peer-1'],
        attempts: 1,
        nextAttemptAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now
      })
      expect((await memory.getReceipt(revId))?.peerSet).toEqual(['peer-1'])
      expect(await memory.listReceipts(scope.workspaceId)).toHaveLength(1)
      expect(
        await memory.addAck({
          revisionId: revId,
          peerId: 'peer-1',
          contentHash: 'sha256:abc',
          signature: 'sig-1',
          receivedAt: now,
          verified: true
        })
      ).toBe(true)
      expect(
        await memory.addAck({
          revisionId: revId,
          peerId: 'peer-1',
          contentHash: 'sha256:abc',
          signature: 'sig-1',
          receivedAt: now,
          verified: true
        })
      ).toBe(false)
      expect((await memory.listAcks(revId))[0]?.verified).toBe(true)
      const wsAcks = await memory.listAcksForWorkspace(scope.workspaceId)
      expect(wsAcks).toHaveLength(1)
      expect(wsAcks[0]?.revisionId).toBe(revId)
      expect(await memory.listAcksForWorkspace('00000000-0000-0000-0000-000000000000')).toEqual([])
      await memory.saveManifest({
        revisionId: revId,
        nodeId: node.id,
        workspaceId: scope.workspaceId,
        contentHash: 'sha256:abc',
        state: 'CONFIRMED',
        dkgRef: 'ual:1',
        createdAt: now,
        confirmedAt: now
      })
      expect((await memory.getManifest(revId))?.state).toBe('CONFIRMED')

      // ProposalStore
      const propA = await proposalStore.create({
        nodeId: node.id,
        workspaceId: scope.workspaceId,
        baseVersion: 1,
        body: 'first prop',
        authorPrincipalId: alice.id
      })
      const propB = await proposalStore.create({
        nodeId: node.id,
        workspaceId: scope.workspaceId,
        baseVersion: 1,
        body: 'second prop',
        authorPrincipalId: alice.id
      })
      expect((await proposalStore.get(propA.id))?.status).toBe('superseded')
      expect((await proposalStore.list(node.id, 'open')).map((p) => p.id)).toEqual([propB.id])
      expect((await proposalStore.decide(propB.id, 'rejected', scope.principalId, 'no'))?.status).toBe('rejected')

      // TaskStore
      const work = await task()
      expect(await taskStore.claimLease({ taskId: work.id, principalId: alice.id })).toBe(true)
      expect(await taskStore.claimLease({ taskId: work.id, principalId: scope.principalId })).toBe(false)
      expect(await taskStore.releaseLease({ taskId: work.id, principalId: scope.principalId })).toBe(false)
      expect(await taskStore.releaseLease({ taskId: work.id, principalId: alice.id })).toBe(true)

      // GithubStore
      const repo = await githubStore.createRepository({
        workspaceId: scope.workspaceId,
        moduleId: scope.moduleId,
        fullName: 'OpenDKG/DKG-Wiki'
      })
      expect((await githubStore.getRepositoryByFullName('OpenDKG/DKG-Wiki'))?.id).toBe(repo.id)
      const pr = await githubStore.upsertObject(repo.id, {
        kind: 'pull_request',
        number: 10,
        state: 'merged',
        title: 'Initial',
        authorLogin: 'brxtrac',
        checks: 'success',
        reviewState: 'approved',
        bodyDigest: 'digest-1',
        updatedAt: now
      })
      const replayedPr = await githubStore.upsertObject(repo.id, {
        kind: 'pull_request',
        number: 10,
        state: 'open',
        title: '',
        authorLogin: '',
        checks: 'pending',
        reviewState: 'none',
        bodyDigest: '',
        updatedAt: now
      })
      expect(replayedPr.state).toBe('merged')
      expect(replayedPr.title).toBe('Initial')
      expect((await githubStore.getObject(pr.id))?.number).toBe(10)
      expect(await githubStore.recordDelivery('delivery-1')).toBe(true)
      expect(await githubStore.recordDelivery('delivery-1')).toBe(false)

      // LedgerStore
      const ledgerEvents = await ledgerStore.events({ workspaceId: scope.workspaceId, type: 'node.created' })
      expect(ledgerEvents.length).toBeGreaterThanOrEqual(2)
      const heat = await ledgerStore.heatmap({
        workspaceId: scope.workspaceId,
        from: new Date(Date.now() - 86_400_000).toISOString(),
        to: new Date(Date.now() + 86_400_000).toISOString(),
        groupBy: 'module'
      })
      expect(heat.length).toBeGreaterThan(0)
    })

    it('handles invitations list/revoke, structured module radar/subscriptions, and 4-tier NoteStore queries (#77, #42)', async () => {
      const scope = fixture.scope()
      const identity = createIdentityStore(fixture.handle)
      const teams = createTeamStore(fixture.handle)
      const noteStore = createNoteStore(fixture.handle)

      const modDown = await identity.createModule({
        projectId: scope.projectId,
        slug: 'web',
        name: 'Web'
      })

      // Invitations list & revoke
      const pendingInv = await teams.createInvitation({
        workspaceId: scope.workspaceId,
        role: 'member',
        tokenHash: 'hash-pending-inv',
        label: 'pending-label',
        createdBy: scope.principalId,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })
      const listedInvs = await teams.listInvitations(scope.workspaceId)
      expect(listedInvs.some((i) => i.id === pendingInv.id && i.label === 'pending-label')).toBe(true)
      expect(await teams.revokeInvitation(scope.workspaceId, pendingInv.id)).toBe(true)
      expect(await teams.revokeInvitation(scope.workspaceId, pendingInv.id)).toBe(false)

      // Structured radar & subscriptions
      await teams.subscribeModule({
        workspaceId: scope.workspaceId,
        upstreamModuleId: scope.moduleId,
        downstreamModuleId: modDown.id,
        createdBy: scope.principalId
      })
      expect(await teams.listDownstreamModules(scope.moduleId)).toEqual([modDown.id])
      await teams.upsertSummary({
        moduleId: scope.moduleId,
        workspaceId: scope.workspaceId,
        summary: 'API ready',
        completedInterfaces: ['/v1/notes'],
        activeBlockers: ['pending review'],
        specChanges: ['added sort tier'],
        updatedBy: scope.principalId
      })
      const fetchedSummary = await teams.getSummary(scope.moduleId)
      expect(fetchedSummary?.specChanges).toEqual(['added sort tier'])
      expect(await teams.unsubscribeModule(scope.workspaceId, scope.moduleId, modDown.id)).toBe(true)

      // 4-tier NoteStore queries
      const ctxPage = await page({ key: 'ctx/spec', title: 'Context Spec' })
      const n1 = await store.create({
        type: 'note',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'note/pinned-b',
        title: 'Beta Note',
        body: 'General design note about caching',
        status: 'active',
        createdBy: scope.principalId,
        meta: { tags: ['design'] }
      })
      const n2 = await store.create({
        type: 'note',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'note/pinned-a',
        title: 'Alpha Retrieval Note',
        body: 'Graph centrality and hybrid retrieval specs',
        status: 'active',
        createdBy: scope.principalId,
        meta: { tags: ['retrieval'] }
      })
      await store.link({
        fromNodeId: n2.id,
        toNodeId: ctxPage.id,
        relation: 'cites',
        createdBy: scope.principalId
      })
      await noteStore.upsertProfile({
        nodeId: n1.id,
        workspaceId: scope.workspaceId,
        isPinned: true,
        pinOrder: 'p0000000000000002',
        colorToken: 'amber',
        verificationStatus: 'indexed',
        sourceType: 'manual'
      })
      await noteStore.upsertProfile({
        nodeId: n2.id,
        workspaceId: scope.workspaceId,
        isPinned: true,
        pinOrder: 'p0000000000000001',
        colorToken: 'blue',
        verificationStatus: 'dkg_verified',
        sourceType: 'ai_pinned',
        structuredMeta: { auto_tags: ['graph', 'vector'], tldr: 'Retrieval spec' }
      })
      await noteStore.touchCited(n1.id, '2026-11-26T00:00:00.000Z')

      const tier1 = await noteStore.queryNotes({ workspaceId: scope.workspaceId, sort: 'pinned' })
      expect(tier1.map((n) => n.id)).toEqual([n2.id, n1.id])

      const tier2 = await noteStore.queryNotes({
        workspaceId: scope.workspaceId,
        sort: 'relevance',
        q: 'retrieval',
        contextNodeId: ctxPage.id
      })
      expect(tier2[0]!.id).toBe(n2.id)

      const tier3Cited = await noteStore.queryNotes({ workspaceId: scope.workspaceId, sort: 'cited' })
      expect(tier3Cited[0]!.id).toBe(n1.id)

      const tier4ByColor = await noteStore.queryNotes({ workspaceId: scope.workspaceId, colorToken: 'blue' })
      expect(tier4ByColor.map((n) => n.id)).toEqual([n2.id])

      const tier4ByAutoTag = await noteStore.queryNotes({ workspaceId: scope.workspaceId, tag: 'vector' })
      expect(tier4ByAutoTag.map((n) => n.id)).toEqual([n2.id])

      const tier4ByVerif = await noteStore.queryNotes({
        workspaceId: scope.workspaceId,
        verificationStatus: 'dkg_verified'
      })
      expect(tier4ByVerif.map((n) => n.id)).toEqual([n2.id])
    })

    it('manages notebooks, selected source chunks, chat messages, and promoted notes (#51)', async () => {
      const scope = fixture.scope()
      const identity = createIdentityStore(fixture.handle)
      const nbStore = createNotebookStore(fixture.handle)

      const otherMod = await identity.createModule({
        projectId: scope.projectId,
        slug: 'web-nb',
        name: 'Web NB'
      })

      const nb1 = await nbStore.createNotebook({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        title: 'API Architecture Notebook',
        editorDraft: 'Initial draft',
        createdBy: scope.principalId
      })
      const nb2 = await nbStore.createNotebook({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: otherMod.id,
        title: 'Web Notebook',
        createdBy: scope.principalId
      })

      expect((await nbStore.getNotebook(nb1.id))?.title).toBe('API Architecture Notebook')
      expect((await nbStore.listNotebooks(scope.workspaceId)).length).toBe(2)
      expect((await nbStore.listNotebooks(scope.workspaceId, scope.moduleId)).map((n) => n.id)).toEqual([nb1.id])
      expect((await nbStore.listNotebooks(scope.workspaceId, undefined, [otherMod.id])).map((n) => n.id)).toEqual([nb2.id])
      expect(await nbStore.listNotebooks(scope.workspaceId, undefined, [])).toEqual([])

      const updatedNb = await nbStore.updateNotebook(nb1.id, { editorDraft: 'Updated synthesis draft' })
      expect(updatedNb?.editorDraft).toBe('Updated synthesis draft')

      const src1 = await nbStore.addSource({
        notebookId: nb1.id,
        workspaceId: scope.workspaceId,
        sourceType: 'markdown',
        title: 'Auth Contract',
        contentHash: 'hash-1',
        isSelected: true,
        createdBy: scope.principalId
      })
      const src2 = await nbStore.addSource({
        notebookId: nb1.id,
        workspaceId: scope.workspaceId,
        sourceType: 'markdown',
        title: 'Billing Spec',
        contentHash: 'hash-2',
        isSelected: false,
        createdBy: scope.principalId
      })

      expect((await nbStore.listSources(nb1.id)).map((s) => s.id)).toEqual([src1.id, src2.id])
      const synced = await nbStore.updateSourceSync(src1.id, { syncStatus: 'indexed', syncError: null })
      expect(synced?.syncStatus).toBe('indexed')

      const c1 = await nbStore.replaceChunks(src1.id, nb1.id, [
        { chunkIndex: 0, headingPath: 'Auth > Tokens', content: 'Bearer tokens required', contentHash: 'ch1', embedding: [1, 0] }
      ])
      await nbStore.replaceChunks(src2.id, nb1.id, [
        { chunkIndex: 0, headingPath: 'Billing', content: 'Invoices monthly', contentHash: 'ch2', embedding: [0, 1] }
      ])

      // Strict SQL filtering: only selected source chunks are returned
      const selected1 = await nbStore.listChunksForSelectedSources(nb1.id)
      expect(selected1.map((c) => c.sourceId)).toEqual([src1.id])
      expect(selected1[0]?.sourceTitle).toBe('Auth Contract')
      expect((await nbStore.getChunk(c1[0]!.id))?.headingPath).toBe('Auth > Tokens')

      await nbStore.setSourceSelected(nb1.id, src1.id, false)
      expect(await nbStore.listChunksForSelectedSources(nb1.id)).toEqual([])

      await nbStore.setSourceSelected(nb1.id, src2.id, true)
      const selected2 = await nbStore.listChunksForSelectedSources(nb1.id)
      expect(selected2.map((c) => c.sourceId)).toEqual([src2.id])

      const msgUser = await nbStore.addMessage({
        notebookId: nb1.id,
        role: 'user',
        body: 'How does billing work?',
        createdBy: scope.principalId
      })
      const msgAssistant = await nbStore.addMessage({
        notebookId: nb1.id,
        role: 'assistant',
        body: 'Invoices run monthly [1].',
        citations: [
          {
            marker: 1,
            sourceId: src2.id,
            chunkId: selected2[0]!.id,
            headingPath: 'Billing',
            sourceTitle: 'Billing Spec',
            quote: 'Invoices monthly'
          }
        ],
        createdBy: scope.principalId
      })
      expect((await nbStore.listMessages(nb1.id)).map((m) => m.id)).toEqual([msgUser.id, msgAssistant.id])

      const nbNote = await nbStore.createNote({
        notebookId: nb1.id,
        workspaceId: scope.workspaceId,
        originType: 'ai_pinned',
        title: 'Billing summary',
        body: 'Invoices run monthly',
        citations: msgAssistant.citations,
        createdBy: scope.principalId
      })
      expect((await nbStore.getNote(nbNote.id))?.title).toBe('Billing summary')
      expect((await nbStore.listNotes(nb1.id)).map((n) => n.id)).toEqual([nbNote.id])

      const promoted = await nbStore.markNotePromoted(nbNote.id, src2.id)
      expect(promoted?.promotedSourceId).toBe(src2.id)

      expect(await nbStore.deleteSource(nb1.id, src2.id)).toBe(true)
      expect(await nbStore.getSource(src2.id)).toBeNull()
      expect(await nbStore.listChunksForSelectedSources(nb1.id)).toEqual([])
    })

    it('verifies ledger hash chain integrity and detects tampered payloads (#45)', async () => {
      const scope = fixture.scope()
      const ledger = createLedgerStore(fixture.handle)

      expect(await ledger.verifyChain(scope.workspaceId)).toEqual({
        valid: true,
        checkedCount: 0,
        brokenAtSeq: null,
        reason: null
      })

      const created = await page({ key: 'ledger/verify-1', title: 'One' })
      await store.update({
        id: created.id,
        expectedVersion: 1,
        authorPrincipalId: scope.principalId,
        patch: { title: 'Two' }
      })
      await store.update({
        id: created.id,
        expectedVersion: 2,
        authorPrincipalId: scope.principalId,
        patch: { title: 'Three' }
      })

      expect(await ledger.verifyChain(scope.workspaceId)).toEqual({
        valid: true,
        checkedCount: 3,
        brokenAtSeq: null,
        reason: null
      })

      const tamperedPayload = JSON.stringify({ nodeId: created.id, tampered: true })
      if (fixture.handle.dialect === 'sqlite') {
        fixture.handle.raw
          .prepare('UPDATE events SET payload_json = ? WHERE workspace_id = ? AND seq = 2')
          .run(tamperedPayload, scope.workspaceId)
      } else {
        await fixture.handle.pool.query(
          'UPDATE events SET payload_json = $1::jsonb WHERE workspace_id = $2 AND seq = 2',
          [tamperedPayload, scope.workspaceId]
        )
      }

      expect(await ledger.verifyChain(scope.workspaceId)).toEqual({
        valid: false,
        checkedCount: 1,
        brokenAtSeq: 2,
        reason: 'hash_mismatch'
      })
    })
  })
}

suite('sqlite store', sqliteFixture)

const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  suite('postgres store', () => pgFixture(pgUrl))
} else {
  describe('postgres store', () => {
    it.skip('runs when TEST_POSTGRES_URL is set', () => {})
  })
}
