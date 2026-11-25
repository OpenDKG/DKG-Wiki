import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

/** Identity and scope. */

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull()
})

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('projects_ws_slug').on(table.workspaceId, table.slug)]
)

export const modules = sqliteTable(
  'modules',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('modules_project_slug').on(table.projectId, table.slug)]
)

export const principals = sqliteTable('principals', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['human', 'agent', 'system'] }).notNull(),
  displayName: text('display_name').notNull(),
  ownerPrincipalId: text('owner_principal_id'),
  capabilitiesJson: text('capabilities_json').notNull().default('[]'),
  status: text('status', { enum: ['active', 'suspended', 'revoked'] })
    .notNull()
    .default('active'),
  createdAt: text('created_at').notNull()
})

export const memberships = sqliteTable(
  'memberships',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    principalId: text('principal_id')
      .notNull()
      .references(() => principals.id),
    role: text('role', { enum: ['admin', 'maintainer', 'member', 'viewer'] }).notNull(),
    moduleId: text('module_id').references(() => modules.id),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('memberships_unique').on(table.workspaceId, table.principalId, table.role, table.moduleId)]
)

/** Unified Entity model (03 §2). */

export const nodes = sqliteTable(
  'nodes',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    moduleId: text('module_id').references(() => modules.id),
    key: text('key').notNull(),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    status: text('status').notNull(),
    version: integer('version').notNull().default(1),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at'),
    dkgRef: text('dkg_ref'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: text('lease_expires_at'),
    metaJson: text('meta_json').notNull().default('{}')
  },
  (table) => [
    uniqueIndex('nodes_scope_key').on(table.workspaceId, table.type, table.key),
    index('nodes_scope_list').on(table.workspaceId, table.type, table.moduleId, table.deletedAt)
  ]
)

export const nodeLinks = sqliteTable(
  'node_links',
  {
    id: text('id').primaryKey(),
    fromNodeId: text('from_node_id')
      .notNull()
      .references(() => nodes.id),
    toNodeId: text('to_node_id')
      .notNull()
      .references(() => nodes.id),
    relation: text('relation').notNull(),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull(),
    metaJson: text('meta_json').notNull().default('{}')
  },
  (table) => [
    uniqueIndex('node_links_unique').on(table.fromNodeId, table.toNodeId, table.relation),
    index('node_links_target').on(table.toNodeId)
  ]
)

export const nodeRevisions = sqliteTable(
  'node_revisions',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id),
    version: integer('version').notNull(),
    snapshotJson: text('snapshot_json').notNull(),
    diffJson: text('diff_json'),
    authorPrincipalId: text('author_principal_id')
      .notNull()
      .references(() => principals.id),
    causeNodeId: text('cause_node_id'),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('node_revisions_version').on(table.nodeId, table.version)]
)

/** Audit and side effects. */

export const events = sqliteTable(
  'events',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    principalId: text('principal_id')
      .notNull()
      .references(() => principals.id),
    nodeId: text('node_id'),
    payloadJson: text('payload_json').notNull().default('{}'),
    prevHash: text('prev_hash'),
    hash: text('hash').notNull(),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('events_ws_seq').on(table.workspaceId, table.seq)]
)

export const outbox = sqliteTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id),
    consumer: text('consumer').notNull(),
    payloadJson: text('payload_json').notNull().default('{}'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at').notNull(),
    state: text('state', { enum: ['pending', 'leased', 'done', 'failed'] })
      .notNull()
      .default('pending'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: text('lease_expires_at'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('outbox_event_consumer').on(table.eventId, table.consumer)]
)
