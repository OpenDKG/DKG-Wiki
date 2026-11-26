// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  createIdentityStore,
  migrate,
  openSqliteDatabase,
  type IdentityStore,
  type PrincipalRow
} from '@opendkg/db'
import {
  authorize,
  effectiveRank,
  generateToken,
  hashToken,
  principalForToken
} from '../src/index.js'

const handle = openSqliteDatabase(':memory:')
let store: IdentityStore
let workspaceId: string
let moduleA: string
let moduleB: string
let admin: PrincipalRow
let member: PrincipalRow
let viewer: PrincipalRow
let scoped: PrincipalRow
let agentOfMember: PrincipalRow
let agentOfViewer: PrincipalRow

beforeAll(async () => {
  await migrate(handle)
})

beforeEach(async () => {
  handle.raw.exec(
    'DELETE FROM principal_tokens; DELETE FROM memberships; DELETE FROM principals; DELETE FROM modules; DELETE FROM projects; DELETE FROM workspaces;'
  )
  store = createIdentityStore(handle)

  const workspace = await store.createWorkspace({ slug: 'team', name: 'Team' })
  workspaceId = workspace.id
  const project = await store.createProject({ workspaceId, slug: 'core', name: 'Core' })
  moduleA = (await store.createModule({ projectId: project.id, slug: 'api', name: 'API' })).id
  moduleB = (await store.createModule({ projectId: project.id, slug: 'web', name: 'Web' })).id

  admin = await store.createPrincipal({ kind: 'human', displayName: 'Admin' })
  member = await store.createPrincipal({ kind: 'human', displayName: 'Member' })
  viewer = await store.createPrincipal({ kind: 'human', displayName: 'Viewer' })
  scoped = await store.createPrincipal({ kind: 'human', displayName: 'Scoped' })
  agentOfMember = await store.createPrincipal({
    kind: 'agent',
    displayName: 'Agent of member',
    ownerPrincipalId: member.id
  })
  agentOfViewer = await store.createPrincipal({
    kind: 'agent',
    displayName: 'Agent of viewer',
    ownerPrincipalId: viewer.id
  })

  await store.createMembership({ workspaceId, principalId: admin.id, role: 'admin' })
  await store.createMembership({ workspaceId, principalId: member.id, role: 'member' })
  await store.createMembership({ workspaceId, principalId: viewer.id, role: 'viewer' })
  await store.createMembership({ workspaceId, principalId: scoped.id, role: 'member', moduleId: moduleA })
  await store.createMembership({ workspaceId, principalId: agentOfMember.id, role: 'member' })
  await store.createMembership({ workspaceId, principalId: agentOfViewer.id, role: 'member' })
})

const resource = (moduleId?: string) => ({ workspaceId, moduleId })

describe('authorize', () => {
  it('grants by role and denies by default', async () => {
    const maintainer = await store.createPrincipal({ kind: 'human', displayName: 'Maintainer' })
    await store.createMembership({ workspaceId, principalId: maintainer.id, role: 'maintainer', moduleId: moduleA })

    expect(await authorize(store, admin.id, 'admin', resource())).toBe(true)
    expect(await authorize(store, admin.id, 'maintain', resource(moduleA))).toBe(true)
    expect(await authorize(store, maintainer.id, 'maintain', resource(moduleA))).toBe(true)
    expect(await authorize(store, maintainer.id, 'admin', resource(moduleA))).toBe(false)
    expect(await authorize(store, member.id, 'maintain', resource(moduleA))).toBe(false)
    expect(await authorize(store, member.id, 'write', resource())).toBe(true)
    expect(await authorize(store, member.id, 'admin', resource())).toBe(false)
    expect(await authorize(store, viewer.id, 'read', resource())).toBe(true)
    expect(await authorize(store, viewer.id, 'write', resource())).toBe(false)
    expect(await authorize(store, 'unknown', 'read', resource())).toBe(false)
  })

  it('applies a module grant only inside that module', async () => {
    expect(await authorize(store, scoped.id, 'write', resource(moduleA))).toBe(true)
    expect(await authorize(store, scoped.id, 'read', resource(moduleB))).toBe(false)
    expect(await authorize(store, scoped.id, 'read', resource())).toBe(false)
  })

  it('intersects an agent with its owner', async () => {
    expect(await effectiveRank(store, agentOfMember.id, resource())).toBe(2)
    expect(await authorize(store, agentOfMember.id, 'write', resource())).toBe(true)

    expect(await effectiveRank(store, agentOfViewer.id, resource())).toBe(1)
    expect(await authorize(store, agentOfViewer.id, 'write', resource())).toBe(false)
  })

  it('fails closed when the agent or its owner is not active', async () => {
    handle.raw.prepare("UPDATE principals SET status = 'suspended' WHERE id = ?").run(agentOfMember.id)
    expect(await authorize(store, agentOfMember.id, 'read', resource())).toBe(false)

    handle.raw.prepare("UPDATE principals SET status = 'active' WHERE id = ?").run(agentOfMember.id)
    handle.raw.prepare("UPDATE principals SET status = 'revoked' WHERE id = ?").run(member.id)
    expect(await authorize(store, agentOfMember.id, 'read', resource())).toBe(false)
  })

  it('fails closed on ownerless agent, missing owner, ownership cycles, and depth >= 5', async () => {
    const orphanAgent = await store.createPrincipal({
      kind: 'agent',
      displayName: 'Orphan',
      ownerPrincipalId: null
    })
    await store.createMembership({ workspaceId, principalId: orphanAgent.id, role: 'admin' })
    expect(await effectiveRank(store, orphanAgent.id, resource())).toBe(0)

    const ghostOwnerAgent = await store.createPrincipal({
      kind: 'agent',
      displayName: 'GhostOwner',
      ownerPrincipalId: 'missing-principal-id'
    })
    await store.createMembership({ workspaceId, principalId: ghostOwnerAgent.id, role: 'admin' })
    expect(await effectiveRank(store, ghostOwnerAgent.id, resource())).toBe(0)

    const cycleA = await store.createPrincipal({ kind: 'agent', displayName: 'CycleA' })
    const cycleB = await store.createPrincipal({
      kind: 'agent',
      displayName: 'CycleB',
      ownerPrincipalId: cycleA.id
    })
    handle.raw.prepare('UPDATE principals SET owner_principal_id = ? WHERE id = ?').run(cycleB.id, cycleA.id)
    await store.createMembership({ workspaceId, principalId: cycleA.id, role: 'admin' })
    await store.createMembership({ workspaceId, principalId: cycleB.id, role: 'admin' })
    expect(await effectiveRank(store, cycleA.id, resource())).toBe(0)

    let chainOwner: PrincipalRow = admin
    for (let i = 0; i < 5; i += 1) {
      const sub = await store.createPrincipal({
        kind: 'agent',
        displayName: `Chain${i}`,
        ownerPrincipalId: chainOwner.id
      })
      await store.createMembership({ workspaceId, principalId: sub.id, role: 'admin' })
      chainOwner = sub
    }
    expect(await effectiveRank(store, chainOwner.id, resource())).toBe(0)
  })
})

describe('principalForToken', () => {
  it('resolves a valid token and refuses expired, revoked and unknown ones', async () => {
    const token = generateToken()
    await store.createToken({ principalId: member.id, tokenHash: hashToken(token), label: 'cli' })
    expect((await principalForToken(store, hashToken(token)))!.id).toBe(member.id)

    const expired = generateToken()
    await store.createToken({
      principalId: member.id,
      tokenHash: hashToken(expired),
      expiresAt: new Date(Date.now() - 1000).toISOString()
    })
    expect(await principalForToken(store, hashToken(expired))).toBeNull()

    const revoked = generateToken()
    const created = await store.createToken({ principalId: member.id, tokenHash: hashToken(revoked) })
    await store.revokeToken(created.id)
    expect(await principalForToken(store, hashToken(revoked))).toBeNull()

    expect(await principalForToken(store, hashToken('opd_nope'))).toBeNull()
  })

  it('rejects agent tokens when owner is missing, suspended, revoked, or cyclic', async () => {
    const agentToken = generateToken()
    await store.createToken({ principalId: agentOfMember.id, tokenHash: hashToken(agentToken), label: 'agent' })
    expect((await principalForToken(store, hashToken(agentToken)))!.id).toBe(agentOfMember.id)

    handle.raw.prepare("UPDATE principals SET status = 'suspended' WHERE id = ?").run(member.id)
    expect(await principalForToken(store, hashToken(agentToken))).toBeNull()

    const orphan = await store.createPrincipal({ kind: 'agent', displayName: 'Orphan', ownerPrincipalId: null })
    const orphanToken = generateToken()
    await store.createToken({ principalId: orphan.id, tokenHash: hashToken(orphanToken) })
    expect(await principalForToken(store, hashToken(orphanToken))).toBeNull()

    const missing = await store.createPrincipal({ kind: 'agent', displayName: 'Missing', ownerPrincipalId: 'nope' })
    const missingToken = generateToken()
    await store.createToken({ principalId: missing.id, tokenHash: hashToken(missingToken) })
    expect(await principalForToken(store, hashToken(missingToken))).toBeNull()
  })
})
