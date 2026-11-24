import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  DuplicateNodeKeyError,
  VersionConflictError,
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
