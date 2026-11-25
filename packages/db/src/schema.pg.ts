import { pgTable, text, integer, timestamp, jsonb, uniqueIndex, index } from 'drizzle-orm/pg-core'

/**
 * PostgreSQL mirror of schema.ts. Column names, indexes and constraints are
 * identical so one mapper serves both dialects (03 §7). Timestamps are stored
 * with time zone and read back as ISO strings; JSON is real jsonb here.
 */

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })

export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  createdAt: at('created_at').notNull()
})

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('projects_ws_slug').on(table.workspaceId, table.slug)]
)

export const modules = pgTable(
  'modules',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('modules_project_slug').on(table.projectId, table.slug)]
)

export const principals = pgTable('principals', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['human', 'agent', 'system'] }).notNull(),
  displayName: text('display_name').notNull(),
  ownerPrincipalId: text('owner_principal_id'),
  capabilitiesJson: jsonb('capabilities_json').$type<string[]>().notNull().default([]),
  status: text('status', { enum: ['active', 'suspended', 'revoked'] })
    .notNull()
    .default('active'),
  createdAt: at('created_at').notNull()
})

export const memberships = pgTable(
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
    createdAt: at('created_at').notNull()
  },
  (table) => [
    uniqueIndex('memberships_unique').on(table.workspaceId, table.principalId, table.role, table.moduleId)
  ]
)

export const nodes = pgTable(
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
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull(),
    deletedAt: at('deleted_at'),
    dkgRef: text('dkg_ref'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: at('lease_expires_at'),
    metaJson: jsonb('meta_json').$type<Record<string, unknown>>().notNull().default({})
  },
  (table) => [
    uniqueIndex('nodes_scope_key').on(table.workspaceId, table.type, table.key),
    index('nodes_scope_list').on(table.workspaceId, table.type, table.moduleId, table.deletedAt)
  ]
)

export const nodeLinks = pgTable(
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
    createdAt: at('created_at').notNull(),
    metaJson: jsonb('meta_json').$type<Record<string, unknown>>().notNull().default({})
  },
  (table) => [
    uniqueIndex('node_links_unique').on(table.fromNodeId, table.toNodeId, table.relation),
    index('node_links_target').on(table.toNodeId)
  ]
)

export const nodeRevisions = pgTable(
  'node_revisions',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id),
    version: integer('version').notNull(),
    snapshotJson: jsonb('snapshot_json').$type<Record<string, unknown>>().notNull(),
    diffJson: jsonb('diff_json').$type<Record<string, unknown> | null>(),
    authorPrincipalId: text('author_principal_id')
      .notNull()
      .references(() => principals.id),
    causeNodeId: text('cause_node_id'),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('node_revisions_version').on(table.nodeId, table.version)]
)

export const events = pgTable(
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
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default({}),
    prevHash: text('prev_hash'),
    hash: text('hash').notNull(),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('events_ws_seq').on(table.workspaceId, table.seq)]
)

export const outbox = pgTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id),
    consumer: text('consumer').notNull(),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default({}),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: at('next_attempt_at').notNull(),
    state: text('state', { enum: ['pending', 'leased', 'done', 'failed'] })
      .notNull()
      .default('pending'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: at('lease_expires_at'),
    lastError: text('last_error'),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('outbox_event_consumer').on(table.eventId, table.consumer)]
)
