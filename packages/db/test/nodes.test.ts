import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@opendkg/core'
import {
  DuplicateNodeKeyError,
  VersionConflictError,
  createNode,
  deleteNode,
  getNode,
  getNodeByKey,
  linkNodes,
  listLinks,
  listNodes,
  listRevisions,
  migrate,
  openDatabase,
  updateNode,
  type DatabaseHandle
} from '../src/index.js'

let handle: DatabaseHandle
let workspaceId: string
let projectId: string
let moduleId: string
let principalId: string

function seedScope(): void {
  const now = new Date().toISOString()
  workspaceId = uuidv7()
  projectId = uuidv7()
  moduleId = uuidv7()
  principalId = uuidv7()

  handle.raw
    .prepare('INSERT INTO workspaces (id, slug, name, created_at) VALUES (?, ?, ?, ?)')
    .run(workspaceId, `ws-${workspaceId.slice(0, 6)}`, 'Test workspace', now)
  handle.raw
    .prepare('INSERT INTO projects (id, workspace_id, slug, name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, workspaceId, 'core', 'Core', now)
  handle.raw
    .prepare('INSERT INTO modules (id, project_id, slug, name, description, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(moduleId, projectId, 'api', 'API', '', now)
  handle.raw
    .prepare('INSERT INTO principals (id, kind, display_name, owner_principal_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(principalId, 'human', 'Founder', null, 'active', now)
}

beforeAll(() => {
  handle = openDatabase(':memory:')
  migrate(handle)
})

beforeEach(() => {
  handle.raw.exec(
    'DELETE FROM node_links; DELETE FROM node_revisions; DELETE FROM nodes; DELETE FROM memberships; DELETE FROM modules; DELETE FROM projects; DELETE FROM principals; DELETE FROM workspaces;'
  )
  seedScope()
})

function newPage(overrides: Partial<Parameters<typeof createNode>[1]> = {}) {
  return createNode(handle.db, {
    type: 'page',
    workspaceId,
    projectId,
    moduleId,
    key: 'onboarding/getting-started',
    title: 'Getting started',
    status: 'draft',
    createdBy: principalId,
    ...overrides
  })
}

describe('node repository', () => {
  it('creates a node with its first immutable revision', () => {
    const node = newPage()
    expect(node.version).toBe(1)
    expect(node.dkgRef).toBeNull()

    const revisions = listRevisions(handle.db, node.id)
    expect(revisions).toHaveLength(1)
    expect(revisions[0]!.version).toBe(1)
    expect(revisions[0]!.diff).toBeNull()
  })

  it('finds a node by id and by scope key', () => {
    const node = newPage()
    expect(getNode(handle.db, node.id)?.title).toBe('Getting started')
    expect(getNodeByKey(handle.db, workspaceId, 'page', 'onboarding/getting-started')?.id).toBe(node.id)
    expect(getNodeByKey(handle.db, workspaceId, 'page', 'missing')).toBeNull()
  })

  it('refuses a duplicate key inside the same workspace and type', () => {
    newPage()
    expect(() => newPage()).toThrow(DuplicateNodeKeyError)
  })

  it('increments version, writes a diff and refuses a stale write', () => {
    const node = newPage()
    const updated = updateNode(handle.db, node.id, 1, { title: 'Welcome' }, principalId)

    expect(updated.version).toBe(2)
    expect(updated.title).toBe('Welcome')

    const revisions = listRevisions(handle.db, node.id)
    expect(revisions).toHaveLength(2)
    expect(revisions[0]!.diff).toEqual({ title: { from: 'Getting started', to: 'Welcome' } })

    expect(() => updateNode(handle.db, node.id, 1, { title: 'Stale' }, principalId)).toThrow(
      VersionConflictError
    )
  })

  it('soft deletes without losing history and hides the node from lists', () => {
    const node = newPage()
    const deleted = deleteNode(handle.db, node.id, 1, principalId)

    expect(deleted.deletedAt).not.toBeNull()
    expect(listNodes(handle.db, { workspaceId })).toHaveLength(0)
    expect(listNodes(handle.db, { workspaceId, includeDeleted: true })).toHaveLength(1)
    expect(listRevisions(handle.db, node.id)).toHaveLength(2)
  })

  it('lists by type and module', () => {
    newPage({ key: 'a', title: 'A' })
    newPage({ key: 'b', title: 'B' })
    createNode(handle.db, {
      type: 'task',
      workspaceId,
      projectId,
      moduleId,
      key: 'task-1',
      title: 'Task',
      status: 'backlog',
      createdBy: principalId
    })

    expect(listNodes(handle.db, { workspaceId, type: 'page' })).toHaveLength(2)
    expect(listNodes(handle.db, { workspaceId, type: 'task' })).toHaveLength(1)
    expect(listNodes(handle.db, { workspaceId, moduleId: 'nope' })).toHaveLength(0)
    expect(
      listNodes(handle.db, { workspaceId, type: 'page' })
        .map((node) => node.title)
        .sort()
    ).toEqual(['A', 'B'])
  })

  it('links two nodes and returns both directions', () => {
    const page = newPage()
    const task = createNode(handle.db, {
      type: 'task',
      workspaceId,
      projectId,
      moduleId,
      key: 'task-2',
      title: 'Implement',
      status: 'backlog',
      createdBy: principalId
    })

    linkNodes(handle.db, {
      fromNodeId: task.id,
      toNodeId: page.id,
      relation: 'implements',
      createdBy: principalId
    })

    expect(listLinks(handle.db, page.id).incoming).toHaveLength(1)
    expect(listLinks(handle.db, task.id).outgoing).toHaveLength(1)
    expect(listLinks(handle.db, page.id).incoming[0]!.relation).toBe('implements')
  })

  it('records the cause of a change so the ledger can answer why', () => {
    const page = newPage()
    const task = createNode(handle.db, {
      type: 'task',
      workspaceId,
      projectId,
      moduleId,
      key: 'task-3',
      title: 'Write the page',
      status: 'in_progress',
      createdBy: principalId
    })

    updateNode(handle.db, page.id, 1, { status: 'published' }, principalId, task.id)
    const latest = listRevisions(handle.db, page.id)[0]!
    expect(latest.causeNodeId).toBe(task.id)
  })
})
