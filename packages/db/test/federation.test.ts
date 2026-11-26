// SPDX-License-Identifier: GPL-3.0-or-later
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createFederationStore, FederationScopeError, type FederationStore } from '../src/index.js'
import { pgFixture, sqliteFixture, type Fixture } from './fixtures.js'

function federationSuite(name: string, make: () => Promise<Fixture>): void {
  describe(name, () => {
    let fixture: Fixture
    let fed: FederationStore

    beforeAll(async () => {
      fixture = await make()
      fed = createFederationStore(fixture.handle)
    })

    afterAll(async () => {
      await fixture.close()
    })

    beforeEach(async () => {
      await fixture.reset()
    })

    it('manages federation_peers, offline federation_queue, federation_conflicts, and idempotent federation_bundles', async () => {
      const scope = fixture.scope()

      // Peers CRUD + cursor + revoke
      const peer = await fed.savePeer({
        workspaceId: scope.workspaceId,
        peerId: 'peer-central',
        displayName: 'Central Relay',
        publicKey: 'ed25519-pub-1',
        encryptionPublicKey: 'x25519-pub-1',
        relayUrl: 'https://relay.example.com',
        mode: 'hybrid'
      })
      expect(peer.peerId).toBe('peer-central')
      expect(peer.mode).toBe('hybrid')
      expect(peer.syncCursor).toBe(0)

      const updatedCursor = await fed.updatePeerCursor(scope.workspaceId, 'peer-central', 7, 'sha256:bundle7')
      expect(updatedCursor?.syncCursor).toBe(7)
      expect(updatedCursor?.lastBundleDigest).toBe('sha256:bundle7')

      // Monotonic cursor never regresses
      const unchangedCursor = await fed.updatePeerCursor(scope.workspaceId, 'peer-central', 3, 'sha256:bundle3')
      expect(unchangedCursor?.syncCursor).toBe(7)

      expect(await fed.listPeers(scope.workspaceId, 'active')).toHaveLength(1)

      // Queue idempotency + retry + ACK
      const q1 = await fed.enqueueBundle({
        workspaceId: scope.workspaceId,
        peerId: 'peer-central',
        bundleId: 'bnd_1',
        bundleDigest: 'sha256:d1',
        kind: 'swm_handoff',
        envelope: { envelopeVersion: 1, bundleId: 'bnd_1' },
        lamportClock: 8
      })
      expect(q1.inserted).toBe(true)

      const q1Dup = await fed.enqueueBundle({
        workspaceId: scope.workspaceId,
        peerId: 'peer-central',
        bundleId: 'bnd_1',
        bundleDigest: 'sha256:d1',
        kind: 'swm_handoff',
        envelope: { envelopeVersion: 1, bundleId: 'bnd_1' },
        lamportClock: 8
      })
      expect(q1Dup.inserted).toBe(false)
      expect(q1Dup.item.id).toBe(q1.item.id)

      await fed.markQueueInFlight(q1.item.id)
      expect((await fed.getQueueItem(q1.item.id))?.state).toBe('in_flight')

      const retried = await fed.markQueueRetry(q1.item.id, 'network_timeout', new Date().toISOString(), 3)
      expect(retried?.state).toBe('queued')
      expect(retried?.attempts).toBe(1)

      const acked = await fed.markQueueAcked(q1.item.id, { ackVersion: 1, signature: 'sig-1' })
      expect(acked?.state).toBe('acked')
      expect(acked?.ack).toEqual({ ackVersion: 1, signature: 'sig-1' })

      // Conflicts preservation + resolution
      const node = await fixture.store.create({
        type: 'page',
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        moduleId: scope.moduleId,
        key: 'fed/conflict-node',
        title: 'Winner',
        body: 'Winning body',
        status: 'active',
        createdBy: scope.principalId
      })
      const conflict = await fed.recordConflict({
        workspaceId: scope.workspaceId,
        nodeId: node.id,
        localRevisionId: 'rev-local',
        remoteRevisionId: 'rev-remote',
        winningRevisionId: 'rev-local',
        losingRevisionId: 'rev-remote',
        localLamport: 3,
        remoteLamport: 3,
        localDigest: 'sha256:ff',
        remoteDigest: 'sha256:aa',
        sourcePeerId: 'peer-central',
        resolutionPolicy: 'sha256_tiebreak',
        losingSnapshot: { title: 'Loser', body: 'Preserved losing content' }
      })
      expect(conflict.status).toBe('open')
      expect(conflict.losingSnapshot).toEqual({ title: 'Loser', body: 'Preserved losing content' })

      const resolved = await fed.resolveConflict(conflict.id)
      expect(resolved?.status).toBe('resolved')
      expect(resolved?.resolvedAt).not.toBeNull()

      // Bundles idempotency + archiveResync flag
      const b1 = await fed.recordBundle({
        workspaceId: scope.workspaceId,
        bundleId: 'bnd_1',
        bundleDigest: 'sha256:d1',
        direction: 'outbound',
        peerId: 'peer-central',
        lamportClock: 8,
        itemCount: 1,
        archiveResync: true,
        summary: { nodes: 1 }
      })
      expect(b1.inserted).toBe(true)
      expect(b1.bundle.archiveResync).toBe(true)
      expect(await fed.hasBundleDigest(scope.workspaceId, 'outbound', 'peer-central', 'sha256:d1')).toBe(true)

      const b1Dup = await fed.recordBundle({
        workspaceId: scope.workspaceId,
        bundleId: 'bnd_1',
        bundleDigest: 'sha256:d1',
        direction: 'outbound',
        peerId: 'peer-central',
        lamportClock: 8,
        itemCount: 1
      })
      expect(b1Dup.inserted).toBe(false)
      expect(await fed.maxLamportClock(scope.workspaceId)).toBe(8)

      expect(await fed.revokePeer(scope.workspaceId, 'peer-central')).toBe(true)
      expect((await fed.getPeer(scope.workspaceId, 'peer-central'))?.status).toBe('revoked')
    })

    it('persists federation_node_identity and blocks cross-workspace node/link/manifest mutations (#105)', async () => {
      const scopeA = fixture.scope()
      const now = new Date().toISOString()

      // 1. Node identity save / read / update
      expect(await fed.getNodeIdentity()).toBeNull()
      const idRow = await fed.saveNodeIdentity({
        nodeId: 'fed-node-1',
        ed25519PublicKey: 'ed-pub-1',
        ed25519PrivateKey: 'ed-priv-1',
        x25519PublicKey: 'x-pub-1',
        x25519PrivateKey: 'x-priv-1',
        encrypted: false
      })
      expect(idRow.slot).toBe('default')
      expect((await fed.getNodeIdentity())?.nodeId).toBe('fed-node-1')

      // 2. Seed a second isolated workspace B
      const wsB = 'ws-b-isolated'
      const prjB = 'prj-b-isolated'
      const modB = 'mod-b-isolated'
      if (fixture.handle.dialect === 'sqlite') {
        fixture.handle.raw
          .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?,?,?,?)')
          .run(wsB, 'ws-b', 'Workspace B', now)
        fixture.handle.raw
          .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?,?,?,?,?)')
          .run(prjB, wsB, 'core-b', 'Core B', now)
        fixture.handle.raw
          .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?,?,?,?,?,?)')
          .run(modB, prjB, 'api-b', 'API B', '', now)
      } else {
        await fixture.handle.pool.query('INSERT INTO workspaces (id, slug, name, created_at) VALUES ($1,$2,$3,$4)', [
          wsB,
          'ws-b',
          'Workspace B',
          now
        ])
        await fixture.handle.pool.query(
          'INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES ($1,$2,$3,$4,$5)',
          [prjB, wsB, 'core-b', 'Core B', now]
        )
        await fixture.handle.pool.query(
          'INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
          [modB, prjB, 'api-b', 'API B', '', now]
        )
      }

      const victimNode = await fixture.store.create({
        type: 'page',
        workspaceId: scopeA.workspaceId,
        projectId: scopeA.projectId,
        moduleId: scopeA.moduleId,
        key: 'victim/page',
        title: 'Victim Original',
        body: 'Untouched',
        status: 'published',
        createdBy: scopeA.principalId
      })
      const wsBNode = await fixture.store.create({
        type: 'page',
        workspaceId: wsB,
        projectId: prjB,
        moduleId: modB,
        key: 'b/page',
        title: 'B Page',
        body: 'B',
        status: 'draft',
        createdBy: scopeA.principalId
      })

      // Cross-workspace overwrite attempts via insert_new, remote_wins, local_wins_preserve_loser must reject
      await expect(
        fed.applyReplicatedNode({
          action: 'insert_new',
          node: { ...victimNode, workspaceId: wsB, projectId: prjB, moduleId: modB, title: 'Hijacked' },
          revisions: []
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      await expect(
        fed.applyReplicatedNode({
          action: 'remote_wins',
          node: { ...victimNode, workspaceId: wsB, projectId: prjB, moduleId: modB, title: 'Hijacked' },
          winningRevision: {
            id: 'rev-hijack',
            nodeId: victimNode.id,
            version: 2,
            snapshot: { title: 'Hijacked' },
            diff: null,
            authorPrincipalId: scopeA.principalId,
            causeNodeId: null,
            createdAt: now
          },
          newVersion: 2,
          updatedMeta: {}
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      await expect(
        fed.applyReplicatedNode({
          action: 'local_wins_preserve_loser',
          workspaceId: wsB,
          nodeId: victimNode.id,
          losingRevision: {
            id: 'rev-loser',
            nodeId: victimNode.id,
            version: 2,
            snapshot: { title: 'Hijack' },
            diff: null,
            authorPrincipalId: scopeA.principalId,
            causeNodeId: null,
            createdAt: now
          },
          winningSnapshot: {},
          winningAuthorPrincipalId: scopeA.principalId,
          losingVersion: 2,
          winningVersion: 3,
          updatedMeta: {}
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      expect((await fixture.store.get(victimNode.id))?.title).toBe('Victim Original')

      // Cross-workspace link rejected
      await expect(
        fed.applyReplicatedLink(
          {
            id: 'lnk-cross',
            fromNodeId: victimNode.id,
            toNodeId: wsBNode.id,
            relation: 'references',
            createdBy: scopeA.principalId,
            createdAt: now,
            meta: {}
          },
          wsB
        )
      ).rejects.toBeInstanceOf(FederationScopeError)

      // Cross-workspace projectId / moduleId injection via insert_new and remote_wins must reject
      await expect(
        fed.applyReplicatedNode({
          action: 'insert_new',
          node: { ...victimNode, id: 'cross-proj-node', workspaceId: wsB, projectId: scopeA.projectId, moduleId: null, key: 'b/cross-proj' },
          revisions: []
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      await expect(
        fed.applyReplicatedNode({
          action: 'insert_new',
          node: { ...victimNode, id: 'cross-mod-node', workspaceId: wsB, projectId: prjB, moduleId: scopeA.moduleId, key: 'b/cross-mod' },
          revisions: []
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      await expect(
        fed.applyReplicatedNode({
          action: 'remote_wins',
          node: { ...wsBNode, moduleId: scopeA.moduleId, title: 'Hijacked Module' },
          winningRevision: {
            id: 'rev-cross-mod-update',
            nodeId: wsBNode.id,
            version: 2,
            snapshot: { title: 'Hijacked Module' },
            diff: null,
            authorPrincipalId: scopeA.principalId,
            causeNodeId: null,
            createdAt: now
          },
          newVersion: 2,
          updatedMeta: {}
        })
      ).rejects.toBeInstanceOf(FederationScopeError)

      // Cross-workspace manifest rejected
      await expect(
        fed.applyArchiveManifest({
          revisionId: 'rev-cross',
          nodeId: victimNode.id,
          workspaceId: wsB,
          contentHash: 'sha256:abc',
          state: 'CONFIRMED',
          dkgRef: 'did:dkg:fake',
          createdAt: now,
          confirmedAt: now
        })
      ).rejects.toBeInstanceOf(FederationScopeError)
    })
  })
}

federationSuite('sqlite federation store', sqliteFixture)
const pgUrl = process.env.TEST_POSTGRES_URL
if (pgUrl) {
  federationSuite('postgres federation store', () => pgFixture(pgUrl))
} else {
  describe.skip('postgres federation store', () => {
    it('runs when TEST_POSTGRES_URL is set', () => {})
  })
}
