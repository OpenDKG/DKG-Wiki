// SPDX-License-Identifier: GPL-3.0-or-later
import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex
} from 'drizzle-orm/pg-core'

/**
 * PostgreSQL mirror of schema.ts. Column names, indexes and constraints are
 * identical so one mapper serves both dialects (03 §7). Timestamps are stored
 * with time zone and read back as ISO strings; JSON is real jsonb here.
 */

const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' })
const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector'
  }
})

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

/** Search projection (0002). */

export const nodeSearch = pgTable(
  'node_search',
  {
    nodeId: text('node_id')
      .primaryKey()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    searchVector: tsvector('search_vector').notNull()
  },
  (table) => [index('node_search_vector').using('gin', table.searchVector)]
)

/** Dual-layer DKG memory & provenance (0003). */

export const peers = pgTable(
  'peers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    displayName: text('display_name').notNull().default(''),
    publicKey: text('public_key').notNull(),
    status: text('status', { enum: ['active', 'revoked'] })
      .notNull()
      .default('active'),
    createdAt: at('created_at').notNull(),
    rotatedAt: at('rotated_at')
  },
  (table) => [index('peers_workspace').on(table.workspaceId)]
)

export const memoryReceipts = pgTable(
  'memory_receipts',
  {
    revisionId: text('revision_id').primaryKey(),
    nodeId: text('node_id').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    tier: text('tier', { enum: ['wm', 'swm', 'archive'] }).notNull(),
    subgraph: text('subgraph').notNull(),
    contentHash: text('content_hash').notNull(),
    dkgRef: text('dkg_ref'),
    localState: text('local_state', { enum: ['written', 'failed'] }).notNull(),
    deliveryState: text('delivery_state', {
      enum: ['LOCAL_ONLY', 'QUEUED_FOR_PEER', 'DELIVERED_ACKED', 'FAILED_RETRY']
    }).notNull(),
    peerSetJson: jsonb('peer_set_json').$type<string[]>().notNull().default([]),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: at('next_attempt_at'),
    lastError: text('last_error'),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [index('memory_receipts_workspace').on(table.workspaceId, table.createdAt)]
)

export const peerAcks = pgTable(
  'peer_acks',
  {
    id: text('id').primaryKey(),
    revisionId: text('revision_id').notNull(),
    peerId: text('peer_id').notNull(),
    contentHash: text('content_hash').notNull(),
    signature: text('signature').notNull(),
    receivedAt: at('received_at').notNull(),
    verified: boolean('verified').notNull().default(false)
  },
  (table) => [uniqueIndex('peer_acks_revision_id_peer_id_unique').on(table.revisionId, table.peerId)]
)

export const archiveManifests = pgTable('archive_manifests', {
  revisionId: text('revision_id').primaryKey(),
  nodeId: text('node_id').notNull(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  contentHash: text('content_hash').notNull(),
  state: text('state', { enum: ['PENDING', 'CONFIRMED', 'FAILED'] }).notNull(),
  dkgRef: text('dkg_ref'),
  createdAt: at('created_at').notNull(),
  confirmedAt: at('confirmed_at')
})

/** Principal credentials (0004). */

export const principalTokens = pgTable(
  'principal_tokens',
  {
    id: text('id').primaryKey(),
    principalId: text('principal_id')
      .notNull()
      .references(() => principals.id),
    tokenHash: text('token_hash').notNull().unique(),
    label: text('label').notNull().default(''),
    createdAt: at('created_at').notNull(),
    expiresAt: at('expires_at'),
    revokedAt: at('revoked_at')
  },
  (table) => [index('principal_tokens_principal').on(table.principalId)]
)

/** Invitations and module radar summaries (0005). */

export const invitations = pgTable(
  'invitations',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    role: text('role', { enum: ['viewer', 'member', 'maintainer', 'admin'] }).notNull(),
    moduleId: text('module_id').references(() => modules.id),
    tokenHash: text('token_hash').notNull().unique(),
    label: text('label').notNull().default(''),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    expiresAt: at('expires_at').notNull(),
    acceptedAt: at('accepted_at'),
    acceptedBy: text('accepted_by').references(() => principals.id),
    revokedAt: at('revoked_at')
  },
  (table) => [index('invitations_workspace').on(table.workspaceId)]
)

export const moduleSummaries = pgTable('module_summaries', {
  moduleId: text('module_id')
    .primaryKey()
    .references(() => modules.id),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  summary: text('summary').notNull(),
  completedInterfacesJson: jsonb('completed_interfaces_json').$type<string[]>().notNull().default([]),
  activeBlockersJson: jsonb('active_blockers_json').$type<string[]>().notNull().default([]),
  specChangesJson: jsonb('spec_changes_json').$type<string[]>().notNull().default([]),
  updatedBy: text('updated_by')
    .notNull()
    .references(() => principals.id),
  updatedAt: at('updated_at').notNull()
})

export const moduleSubscriptions = pgTable(
  'module_subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    upstreamModuleId: text('upstream_module_id')
      .notNull()
      .references(() => modules.id),
    downstreamModuleId: text('downstream_module_id')
      .notNull()
      .references(() => modules.id),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [
    uniqueIndex('module_subscriptions_upstream_module_id_downstream_module_id_unique').on(
      table.upstreamModuleId,
      table.downstreamModuleId
    ),
    index('module_subscriptions_ws').on(table.workspaceId, table.upstreamModuleId)
  ]
)

export const noteProfiles = pgTable(
  'note_profiles',
  {
    nodeId: text('node_id')
      .primaryKey()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    isPinned: boolean('is_pinned').notNull().default(false),
    pinOrder: text('pin_order'),
    colorToken: text('color_token'),
    verificationStatus: text('verification_status', { enum: ['local_draft', 'indexed', 'dkg_verified'] })
      .notNull()
      .default('local_draft'),
    sourceType: text('source_type').notNull().default('manual'),
    lastCitedAt: at('last_cited_at'),
    structuredMetaJson: jsonb('structured_meta_json').$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [index('note_profiles_sort').on(table.workspaceId, table.isPinned, table.pinOrder)]
)

/** Agent proposals (0006). */

export const proposals = pgTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    baseVersion: integer('base_version').notNull(),
    body: text('body').notNull(),
    summary: text('summary').notNull().default(''),
    authorPrincipalId: text('author_principal_id')
      .notNull()
      .references(() => principals.id),
    status: text('status', { enum: ['open', 'accepted', 'rejected', 'superseded'] }).notNull(),
    decidedBy: text('decided_by').references(() => principals.id),
    decidedAt: at('decided_at'),
    decisionNote: text('decision_note'),
    createdAt: at('created_at').notNull()
  },
  (table) => [index('proposals_node').on(table.nodeId, table.status)]
)

/** GitHub repositories, objects and webhook deliveries (0008). */

export const githubRepositories = pgTable('github_repositories', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  moduleId: text('module_id').references(() => modules.id),
  fullName: text('full_name').notNull().unique(),
  defaultBranch: text('default_branch').notNull().default('main'),
  createdAt: at('created_at').notNull(),
  lastSyncedAt: at('last_synced_at')
})

export const githubObjects = pgTable(
  'github_objects',
  {
    id: text('id').primaryKey(),
    repoId: text('repo_id')
      .notNull()
      .references(() => githubRepositories.id),
    kind: text('kind', { enum: ['issue', 'pull_request'] }).notNull(),
    number: integer('number').notNull(),
    state: text('state').notNull(),
    title: text('title').notNull().default(''),
    authorLogin: text('author_login').notNull().default(''),
    checks: text('checks').notNull().default('unknown'),
    reviewState: text('review_state').notNull().default('none'),
    bodyDigest: text('body_digest').notNull().default(''),
    updatedAt: at('updated_at').notNull(),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('github_objects_repo_id_kind_number_unique').on(table.repoId, table.kind, table.number)]
)

export const githubDeliveries = pgTable('github_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  receivedAt: at('received_at').notNull()
})

/** AI Notebook Workspace (0010). */

export const notebooks = pgTable(
  'notebooks',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    moduleId: text('module_id').references(() => modules.id),
    title: text('title').notNull(),
    editorDraft: text('editor_draft').notNull().default(''),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [index('notebooks_ws').on(table.workspaceId, table.moduleId, table.updatedAt)]
)

export const notebookSources = pgTable(
  'notebook_sources',
  {
    id: text('id').primaryKey(),
    notebookId: text('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    sourceNodeId: text('source_node_id').references(() => nodes.id),
    sourceType: text('source_type').notNull(),
    title: text('title').notNull(),
    dkgUal: text('dkg_ual'),
    contentHash: text('content_hash').notNull(),
    isSelected: boolean('is_selected').notNull().default(true),
    syncStatus: text('sync_status', { enum: ['pending', 'indexed', 'error'] })
      .notNull()
      .default('pending'),
    syncError: text('sync_error'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [index('notebook_sources_nb').on(table.notebookId, table.isSelected)]
)

export const sourceChunks = pgTable(
  'source_chunks',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id')
      .notNull()
      .references(() => notebookSources.id, { onDelete: 'cascade' }),
    notebookId: text('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    headingPath: text('heading_path').notNull().default(''),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    embeddingJson: jsonb('embedding_json').$type<number[]>().notNull().default([]),
    createdAt: at('created_at').notNull()
  },
  (table) => [
    index('source_chunks_source').on(table.sourceId, table.chunkIndex),
    index('source_chunks_nb').on(table.notebookId)
  ]
)

export const notebookNotes = pgTable(
  'notebook_notes',
  {
    id: text('id').primaryKey(),
    notebookId: text('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    noteNodeId: text('note_node_id').references(() => nodes.id),
    originType: text('origin_type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    citationsJson: jsonb('citations_json').$type<unknown[]>().notNull().default([]),
    promotedSourceId: text('promoted_source_id'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [index('notebook_notes_nb').on(table.notebookId, table.createdAt)]
)

export const notebookMessages = pgTable(
  'notebook_messages',
  {
    id: text('id').primaryKey(),
    notebookId: text('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    body: text('body').notNull(),
    citationsJson: jsonb('citations_json').$type<unknown[]>().notNull().default([]),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [index('notebook_messages_nb').on(table.notebookId, table.createdAt)]
)

/** Collaborative Infinite Whiteboard (0011). */

export const whiteboards = pgTable(
  'whiteboards',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id')
      .notNull()
      .unique()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    moduleId: text('module_id').references(() => modules.id),
    title: text('title').notNull(),
    sceneId: text('scene_id').notNull().unique(),
    snapshotRevision: integer('snapshot_revision').notNull().default(0),
    pendingUpdatesCount: integer('pending_updates_count').notNull().default(0),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [index('whiteboards_ws').on(table.workspaceId, table.moduleId, table.updatedAt)]
)

export const whiteboardSnapshots = pgTable(
  'whiteboard_snapshots',
  {
    id: text('id').primaryKey(),
    whiteboardId: text('whiteboard_id')
      .notNull()
      .references(() => whiteboards.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    stateBase64: text('state_base64').notNull(),
    elementCount: integer('element_count').notNull().default(0),
    restoredFromRevision: integer('restored_from_revision'),
    reason: text('reason').notNull().default('manual'),
    authorPrincipalId: text('author_principal_id')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('whiteboard_snapshots_rev').on(table.whiteboardId, table.revision)]
)

export const whiteboardUpdates = pgTable(
  'whiteboard_updates',
  {
    id: text('id').primaryKey(),
    whiteboardId: text('whiteboard_id')
      .notNull()
      .references(() => whiteboards.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    updateBase64: text('update_base64').notNull(),
    authorPrincipalId: text('author_principal_id')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [uniqueIndex('whiteboard_updates_seq').on(table.whiteboardId, table.seq)]
)

export const whiteboardCards = pgTable(
  'whiteboard_cards',
  {
    id: text('id').primaryKey(),
    whiteboardId: text('whiteboard_id')
      .notNull()
      .references(() => whiteboards.id, { onDelete: 'cascade' }),
    cardNodeId: text('card_node_id')
      .notNull()
      .references(() => nodes.id),
    elementId: text('element_id').notNull(),
    refNodeId: text('ref_node_id').references(() => nodes.id),
    label: text('label').notNull(),
    x: doublePrecision('x').notNull().default(0),
    y: doublePrecision('y').notNull().default(0),
    w: doublePrecision('w').notNull().default(240),
    h: doublePrecision('h').notNull().default(120),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('whiteboard_cards_elem').on(table.whiteboardId, table.elementId),
    index('whiteboard_cards_ref').on(table.refNodeId)
  ]
)

/** Multi-node hybrid federation, relay queue, conflicts & bundles (0012). */

export const federationPeers = pgTable(
  'federation_peers',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    peerId: text('peer_id').notNull(),
    displayName: text('display_name').notNull().default(''),
    publicKey: text('public_key').notNull(),
    encryptionPublicKey: text('encryption_public_key'),
    relayUrl: text('relay_url').notNull().default(''),
    mode: text('mode', { enum: ['local', 'self_hosted', 'hybrid'] })
      .notNull()
      .default('hybrid'),
    status: text('status', { enum: ['active', 'paused', 'revoked'] })
      .notNull()
      .default('active'),
    syncCursor: integer('sync_cursor').notNull().default(0),
    lastBundleDigest: text('last_bundle_digest'),
    lastSyncedAt: at('last_synced_at'),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull(),
    rotatedAt: at('rotated_at')
  },
  (table) => [
    uniqueIndex('federation_peers_workspace_id_peer_id_unique').on(table.workspaceId, table.peerId),
    index('federation_peers_ws').on(table.workspaceId, table.status)
  ]
)

export const federationQueue = pgTable(
  'federation_queue',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    peerId: text('peer_id').notNull(),
    bundleId: text('bundle_id').notNull(),
    bundleDigest: text('bundle_digest').notNull(),
    kind: text('kind', { enum: ['delta_bundle', 'swm_handoff', 'archive_resync'] })
      .notNull()
      .default('delta_bundle'),
    envelopeJson: jsonb('envelope_json').$type<Record<string, unknown>>().notNull(),
    lamportClock: integer('lamport_clock').notNull().default(0),
    state: text('state', { enum: ['queued', 'in_flight', 'acked', 'failed'] })
      .notNull()
      .default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: at('next_attempt_at'),
    lastError: text('last_error'),
    ackJson: jsonb('ack_json').$type<Record<string, unknown> | null>(),
    ackedAt: at('acked_at'),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('federation_queue_workspace_id_peer_id_bundle_digest_unique').on(
      table.workspaceId,
      table.peerId,
      table.bundleDigest
    ),
    index('federation_queue_ws_state').on(table.workspaceId, table.peerId, table.state, table.nextAttemptAt)
  ]
)

export const federationConflicts = pgTable(
  'federation_conflicts',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    nodeId: text('node_id')
      .notNull()
      .references(() => nodes.id),
    localRevisionId: text('local_revision_id').notNull(),
    remoteRevisionId: text('remote_revision_id').notNull(),
    winningRevisionId: text('winning_revision_id').notNull(),
    losingRevisionId: text('losing_revision_id').notNull(),
    localLamport: integer('local_lamport').notNull(),
    remoteLamport: integer('remote_lamport').notNull(),
    localDigest: text('local_digest').notNull(),
    remoteDigest: text('remote_digest').notNull(),
    sourcePeerId: text('source_peer_id').notNull(),
    resolutionPolicy: text('resolution_policy').notNull(),
    losingSnapshotJson: jsonb('losing_snapshot_json').$type<Record<string, unknown>>().notNull(),
    status: text('status', { enum: ['open', 'resolved'] })
      .notNull()
      .default('open'),
    createdAt: at('created_at').notNull(),
    resolvedAt: at('resolved_at')
  },
  (table) => [index('federation_conflicts_ws').on(table.workspaceId, table.nodeId, table.createdAt)]
)

export const federationBundles = pgTable(
  'federation_bundles',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    bundleId: text('bundle_id').notNull(),
    bundleDigest: text('bundle_digest').notNull(),
    direction: text('direction', { enum: ['outbound', 'inbound'] }).notNull(),
    peerId: text('peer_id').notNull(),
    lamportClock: integer('lamport_clock').notNull().default(0),
    itemCount: integer('item_count').notNull().default(0),
    archiveResync: boolean('archive_resync').notNull().default(false),
    summaryJson: jsonb('summary_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: at('created_at').notNull(),
    appliedAt: at('applied_at')
  },
  (table) => [
    uniqueIndex('federation_bundles_ws_dir_peer_digest_unique').on(
      table.workspaceId,
      table.direction,
      table.peerId,
      table.bundleDigest
    ),
    index('federation_bundles_ws').on(table.workspaceId, table.direction, table.createdAt)
  ]
)

/** Persistent federation node keypair (0014). */

export const federationNodeIdentity = pgTable('federation_node_identity', {
  slot: text('slot').primaryKey(),
  nodeId: text('node_id').notNull(),
  ed25519PublicKey: text('ed25519_public_key').notNull(),
  ed25519PrivateKey: text('ed25519_private_key').notNull(),
  x25519PublicKey: text('x25519_public_key').notNull(),
  x25519PrivateKey: text('x25519_private_key').notNull(),
  encrypted: boolean('encrypted').notNull().default(false),
  createdAt: at('created_at').notNull(),
  updatedAt: at('updated_at').notNull()
})

/** Documents & File Management Pipeline (0013). */

export const documents = pgTable(
  'documents',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    moduleId: text('module_id').references(() => modules.id),
    fileNodeId: text('file_node_id').references(() => nodes.id),
    folderPath: text('folder_path').notNull().default('/'),
    filename: text('filename').notNull(),
    title: text('title').notNull(),
    mimeType: text('mime_type').notNull(),
    currentVersion: integer('current_version').notNull().default(1),
    currentSha256: text('current_sha256').notNull(),
    currentByteSize: integer('current_byte_size').notNull().default(0),
    extractionStatus: text('extraction_status', { enum: ['pending', 'indexed', 'failed'] })
      .notNull()
      .default('pending'),
    extractionError: text('extraction_error'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull(),
    updatedAt: at('updated_at').notNull(),
    deletedAt: at('deleted_at')
  },
  (table) => [
    index('documents_ws_folder').on(table.workspaceId, table.moduleId, table.folderPath, table.deletedAt, table.updatedAt)
  ]
)

export const documentVersions = pgTable(
  'document_versions',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    versionNumber: integer('version_number').notNull(),
    objectKey: text('object_key').notNull(),
    sha256: text('sha256').notNull(),
    byteSize: integer('byte_size').notNull(),
    mimeType: text('mime_type').notNull(),
    extractedText: text('extracted_text').notNull().default(''),
    previewJson: jsonb('preview_json').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: at('created_at').notNull()
  },
  (table) => [
    uniqueIndex('document_versions_doc_ver').on(table.documentId, table.versionNumber),
    index('document_versions_key').on(table.objectKey)
  ]
)

export const documentChunks = pgTable(
  'document_chunks',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    moduleId: text('module_id').references(() => modules.id),
    chunkIndex: integer('chunk_index').notNull(),
    headingPath: text('heading_path').notNull().default(''),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    embeddingJson: jsonb('embedding_json').$type<number[]>().notNull().default([]),
    createdAt: at('created_at').notNull()
  },
  (table) => [
    index('document_chunks_doc').on(table.documentId, table.versionNumber, table.chunkIndex),
    index('document_chunks_scope').on(table.workspaceId, table.moduleId)
  ]
)

export const documentChunkSearch = pgTable(
  'document_chunk_search',
  {
    chunkId: text('chunk_id')
      .primaryKey()
      .references(() => documentChunks.id, { onDelete: 'cascade' }),
    content: text('content').notNull(),
    searchVector: tsvector('search_vector').notNull()
  },
  (table) => [index('document_chunk_search_vector').using('gin', table.searchVector)]
)

export const documentExtractions = pgTable(
  'document_extractions',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    moduleId: text('module_id').references(() => modules.id),
    proposalId: text('proposal_id').references(() => proposals.id),
    targetNodeId: text('target_node_id').references(() => nodes.id),
    targetType: text('target_type').notNull().default('page'),
    proposedTitle: text('proposed_title').notNull(),
    proposedBody: text('proposed_body').notNull(),
    framedContent: text('framed_content').notNull(),
    trust: text('trust').notNull().default('untrusted'),
    status: text('status', { enum: ['pending', 'approved', 'rejected'] })
      .notNull()
      .default('pending'),
    promotedNodeId: text('promoted_node_id').references(() => nodes.id),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    decidedBy: text('decided_by').references(() => principals.id),
    decidedAt: at('decided_at'),
    decisionNote: text('decision_note'),
    createdAt: at('created_at').notNull()
  },
  (table) => [
    index('document_extractions_doc').on(table.documentId, table.status, table.createdAt),
    index('document_extractions_ws').on(table.workspaceId, table.status)
  ]
)
