// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  createLedgerStore,
  createWhiteboardStore,
  dumpDatabase,
  migrate,
  openSqliteDatabase,
  restoreDatabase,
  type NodeStore,
  type WhiteboardStore
} from '../src/index.js'
import { pgFixture, sqliteFixture, type Fixture } from './fixtures.js'

function whiteboardSuite(name: string, make: () => Promise<Fixture>): void {
  describe(name, () => {
    let fixture: Fixture
    let store: NodeStore
    let wbStore: WhiteboardStore

    beforeAll(async () => {
      fixture = await make()
      store = fixture.store
      wbStore = createWhiteboardStore(fixture.handle)
    })

    afterAll(async () => {
      await fixture.close()
    })

    beforeEach(async () => {
      await fixture.reset()
    })

    it('creates whiteboard, merges concurrent Yjs updates, and compacts bounded update log into snapshots', async () => {
      const scope = fixture.scope()
      const created = await wbStore.createWhiteboard({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        title: 'System Map',
        createdBy: scope.principalId
      })
      expect(created.node.type).toBe('whiteboard')
      expect(created.snapshot.revision).toBe(1)

      // Two concurrent Yjs clients starting from initial state
      const docA = new Y.Doc()
      const docB = new Y.Doc()
      Y.applyUpdate(docA, Uint8Array.from(Buffer.from(created.snapshot.stateBase64, 'base64')))
      Y.applyUpdate(docB, Uint8Array.from(Buffer.from(created.snapshot.stateBase64, 'base64')))

      let updA!: Uint8Array
      let updB!: Uint8Array
      docA.on('update', (u: Uint8Array) => {
        updA = u
      })
      docB.on('update', (u: Uint8Array) => {
        updB = u
      })

      docA.transact(() => {
        docA.getMap('elements').set('el-a', { id: 'el-a', kind: 'sticky', x: 10, y: 20, w: 180, h: 120, text: 'Alpha' })
        docA.getArray('order').push(['el-a'])
      })
      docB.transact(() => {
        docB.getMap('elements').set('el-b', { id: 'el-b', kind: 'rect', x: 250, y: 40, w: 160, h: 90, text: 'Beta' })
        docB.getArray('order').push(['el-b'])
      })

      await wbStore.appendUpdate({
        whiteboardId: created.whiteboard.id,
        updateBase64: Buffer.from(updA).toString('base64'),
        authorPrincipalId: scope.principalId,
        compactThreshold: 3
      })
      const second = await wbStore.appendUpdate({
        whiteboardId: created.whiteboard.id,
        updateBase64: Buffer.from(updB).toString('base64'),
        authorPrincipalId: scope.principalId,
        compactThreshold: 3
      })
      expect(second.snapshotCreated).toBeNull()
      expect(second.whiteboard.pendingUpdatesCount).toBe(2)

      // Third update triggers compaction at compactThreshold=3, bounding whiteboard_updates
      docA.transact(() => {
        docA.getMap('elements').set('el-c', { id: 'el-c', kind: 'frame', x: 0, y: 0, w: 500, h: 300, text: 'Frame' })
        docA.getArray('order').push(['el-c'])
      })
      const third = await wbStore.appendUpdate({
        whiteboardId: created.whiteboard.id,
        updateBase64: Buffer.from(updA).toString('base64'),
        authorPrincipalId: scope.principalId,
        compactThreshold: 3
      })
      expect(third.snapshotCreated).not.toBeNull()
      expect(third.snapshotCreated!.revision).toBe(2)
      expect(third.snapshotCreated!.elementCount).toBe(3)
      expect(third.whiteboard.pendingUpdatesCount).toBe(0)

      const state = await wbStore.getState(created.whiteboard.id)
      expect(state!.updates).toHaveLength(0)

      const mergedDoc = new Y.Doc()
      Y.applyUpdate(mergedDoc, Uint8Array.from(Buffer.from(state!.stateBase64, 'base64')))
      expect(mergedDoc.getMap('elements').size).toBe(3)
      expect(mergedDoc.getMap('elements').get('el-a')).toMatchObject({ text: 'Alpha' })
      expect(mergedDoc.getMap('elements').get('el-b')).toMatchObject({ text: 'Beta' })
      expect(mergedDoc.getMap('elements').get('el-c')).toMatchObject({ text: 'Frame' })

      docA.destroy()
      docB.destroy()
      mergedDoc.destroy()
    })

    it('performs non-destructive snapshot restore with audit event and manages Smart Card attached_to links', async () => {
      const scope = fixture.scope()
      const ledger = createLedgerStore(fixture.handle)
      const created = await wbStore.createWhiteboard({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        title: 'Sprint Board',
        createdBy: scope.principalId
      })

      const targetTask = await store.create({
        type: 'task',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'task/wb-1',
        title: 'Design CRDT schema',
        status: 'in_progress',
        createdBy: scope.principalId
      })

      const card = await wbStore.upsertCard({
        whiteboardId: created.whiteboard.id,
        elementId: 'card-el-1',
        refNodeId: targetTask.id,
        label: 'task',
        x: 100,
        y: 120,
        w: 240,
        h: 112,
        authorPrincipalId: scope.principalId
      })
      expect(card.refNodeId).toBe(targetTask.id)

      const linksBefore = await store.links(card.cardNodeId)
      expect(linksBefore.outgoing.some((l) => l.toNodeId === targetTask.id && l.relation === 'attached_to')).toBe(true)

      // Unlinking removes attached_to link without deleting targetTask
      const unlinked = await wbStore.unlinkCard(created.whiteboard.id, card.id, scope.principalId)
      expect(unlinked?.refNodeId).toBeNull()
      const linksAfter = await store.links(card.cardNodeId)
      expect(linksAfter.outgoing).toHaveLength(0)
      expect((await store.get(targetTask.id))?.deletedAt).toBeNull()

      // Snapshot & non-destructive restore
      const doc = new Y.Doc()
      doc.transact(() => {
        doc.getMap('elements').set('n1', { id: 'n1', kind: 'sticky', x: 10, y: 10, w: 120, h: 80, text: 'Rev 2' })
        doc.getArray('order').push(['n1'])
      })
      const snap2 = await wbStore.createSnapshot({
        whiteboardId: created.whiteboard.id,
        authorPrincipalId: scope.principalId,
        stateBase64: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
      })
      expect(snap2.snapshot.revision).toBe(2)

      doc.transact(() => {
        doc.getMap('elements').set('n2', { id: 'n2', kind: 'rect', x: 30, y: 30, w: 120, h: 80, text: 'Rev 3' })
        doc.getArray('order').push(['n2'])
      })
      const snap3 = await wbStore.createSnapshot({
        whiteboardId: created.whiteboard.id,
        authorPrincipalId: scope.principalId,
        stateBase64: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
      })
      expect(snap3.snapshot.revision).toBe(3)

      const restored = await wbStore.restoreSnapshot({
        whiteboardId: created.whiteboard.id,
        targetRevision: 2,
        authorPrincipalId: scope.principalId
      })
      expect(restored.snapshot.revision).toBe(4)
      expect(restored.snapshot.restoredFromRevision).toBe(2)
      expect(restored.snapshot.reason).toBe('restore')
      expect(restored.snapshot.elementCount).toBe(1)

      const allSnaps = await wbStore.listSnapshots(created.whiteboard.id)
      expect(allSnaps.map((s) => s.revision)).toEqual([4, 3, 2, 1])

      const verification = await ledger.verifyChain(scope.workspaceId)
      expect(verification.valid).toBe(true)

      doc.destroy()
    })

    it('exports and restores whiteboard tables cleanly via dumpDatabase/restoreDatabase', async () => {
      const scope = fixture.scope()
      const created = await wbStore.createWhiteboard({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        title: 'Exportable Board',
        createdBy: scope.principalId
      })
      const dump = await dumpDatabase(fixture.handle)
      expect(dump.tables.whiteboards).toHaveLength(1)
      expect(dump.tables.whiteboard_snapshots).toHaveLength(1)

      const target = openSqliteDatabase(':memory:')
      await migrate(target)
      const res = await restoreDatabase(target, dump)
      expect(res.rows).toBeGreaterThan(0)
      const restoredStore = createWhiteboardStore(target)
      const wb = await restoredStore.getWhiteboard(created.whiteboard.id)
      expect(wb?.title).toBe('Exportable Board')
      target.raw.close()
    })
  })
}

whiteboardSuite('sqlite whiteboard store (#48)', sqliteFixture)
const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  whiteboardSuite('postgres whiteboard store (#48)', () => pgFixture(pgUrl))
}
