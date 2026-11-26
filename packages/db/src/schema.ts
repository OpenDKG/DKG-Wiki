// SPDX-License-Identifier: GPL-3.0-or-later
import { sqliteTable, text, integer, real, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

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

/** Search projection (0002). */

export const nodeSearch = sqliteTable('node_search', {
  nodeId: text('node_id').notNull(),
  text: text('text').notNull()
})

/** Dual-layer DKG memory & provenance (0003). */

export const peers = sqliteTable(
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
    createdAt: text('created_at').notNull(),
    rotatedAt: text('rotated_at')
  },
  (table) => [index('peers_workspace').on(table.workspaceId)]
)

export const memoryReceipts = sqliteTable(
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
    peerSetJson: text('peer_set_json').notNull().default('[]'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    lastError: text('last_error'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [index('memory_receipts_workspace').on(table.workspaceId, table.createdAt)]
)

export const peerAcks = sqliteTable(
  'peer_acks',
  {
    id: text('id').primaryKey(),
    revisionId: text('revision_id').notNull(),
    peerId: text('peer_id').notNull(),
    contentHash: text('content_hash').notNull(),
    signature: text('signature').notNull(),
    receivedAt: text('received_at').notNull(),
    verified: integer('verified').notNull().default(0)
  },
  (table) => [uniqueIndex('peer_acks_revision_id_peer_id_unique').on(table.revisionId, table.peerId)]
)

export const archiveManifests = sqliteTable('archive_manifests', {
  revisionId: text('revision_id').primaryKey(),
  nodeId: text('node_id').notNull(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  contentHash: text('content_hash').notNull(),
  state: text('state', { enum: ['PENDING', 'CONFIRMED', 'FAILED'] }).notNull(),
  dkgRef: text('dkg_ref'),
  createdAt: text('created_at').notNull(),
  confirmedAt: text('confirmed_at')
})

/** Principal credentials (0004). */

export const principalTokens = sqliteTable(
  'principal_tokens',
  {
    id: text('id').primaryKey(),
    principalId: text('principal_id')
      .notNull()
      .references(() => principals.id),
    tokenHash: text('token_hash').notNull().unique(),
    label: text('label').notNull().default(''),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    revokedAt: text('revoked_at')
  },
  (table) => [index('principal_tokens_principal').on(table.principalId)]
)

/** Invitations and module radar summaries (0005). */

export const invitations = sqliteTable(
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
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    acceptedAt: text('accepted_at'),
    acceptedBy: text('accepted_by').references(() => principals.id),
    revokedAt: text('revoked_at')
  },
  (table) => [index('invitations_workspace').on(table.workspaceId)]
)

export const moduleSummaries = sqliteTable('module_summaries', {
  moduleId: text('module_id')
    .primaryKey()
    .references(() => modules.id),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  summary: text('summary').notNull(),
  completedInterfacesJson: text('completed_interfaces_json').notNull().default('[]'),
  activeBlockersJson: text('active_blockers_json').notNull().default('[]'),
  specChangesJson: text('spec_changes_json').notNull().default('[]'),
  updatedBy: text('updated_by')
    .notNull()
    .references(() => principals.id),
  updatedAt: text('updated_at').notNull()
})

export const moduleSubscriptions = sqliteTable(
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
    createdAt: text('created_at').notNull()
  },
  (table) => [
    uniqueIndex('module_subscriptions_upstream_module_id_downstream_module_id_unique').on(
      table.upstreamModuleId,
      table.downstreamModuleId
    ),
    index('module_subscriptions_ws').on(table.workspaceId, table.upstreamModuleId)
  ]
)

export const noteProfiles = sqliteTable(
  'note_profiles',
  {
    nodeId: text('node_id')
      .primaryKey()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    isPinned: integer('is_pinned').notNull().default(0),
    pinOrder: text('pin_order'),
    colorToken: text('color_token'),
    verificationStatus: text('verification_status', { enum: ['local_draft', 'indexed', 'dkg_verified'] })
      .notNull()
      .default('local_draft'),
    sourceType: text('source_type').notNull().default('manual'),
    lastCitedAt: text('last_cited_at'),
    structuredMetaJson: text('structured_meta_json').notNull().default('{}'),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [index('note_profiles_sort').on(table.workspaceId, table.isPinned, table.pinOrder)]
)

/** Agent proposals (0006). */

export const proposals = sqliteTable(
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
    decidedAt: text('decided_at'),
    decisionNote: text('decision_note'),
    createdAt: text('created_at').notNull()
  },
  (table) => [index('proposals_node').on(table.nodeId, table.status)]
)

/** GitHub repositories, objects and webhook deliveries (0008). */

export const githubRepositories = sqliteTable('github_repositories', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id')
    .notNull()
    .references(() => workspaces.id),
  moduleId: text('module_id').references(() => modules.id),
  fullName: text('full_name').notNull().unique(),
  defaultBranch: text('default_branch').notNull().default('main'),
  createdAt: text('created_at').notNull(),
  lastSyncedAt: text('last_synced_at')
})

export const githubObjects = sqliteTable(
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
    updatedAt: text('updated_at').notNull(),
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('github_objects_repo_id_kind_number_unique').on(table.repoId, table.kind, table.number)]
)

export const githubDeliveries = sqliteTable('github_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  receivedAt: text('received_at').notNull()
})

/** AI Notebook Workspace (0010). */

export const notebooks = sqliteTable(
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
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [index('notebooks_ws').on(table.workspaceId, table.moduleId, table.updatedAt)]
)

export const notebookSources = sqliteTable(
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
    isSelected: integer('is_selected').notNull().default(1),
    syncStatus: text('sync_status', { enum: ['pending', 'indexed', 'error'] })
      .notNull()
      .default('pending'),
    syncError: text('sync_error'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [index('notebook_sources_nb').on(table.notebookId, table.isSelected)]
)

export const sourceChunks = sqliteTable(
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
    embeddingJson: text('embedding_json').notNull().default('[]'),
    createdAt: text('created_at').notNull()
  },
  (table) => [
    index('source_chunks_source').on(table.sourceId, table.chunkIndex),
    index('source_chunks_nb').on(table.notebookId)
  ]
)

export const notebookNotes = sqliteTable(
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
    citationsJson: text('citations_json').notNull().default('[]'),
    promotedSourceId: text('promoted_source_id'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull()
  },
  (table) => [index('notebook_notes_nb').on(table.notebookId, table.createdAt)]
)

export const notebookMessages = sqliteTable(
  'notebook_messages',
  {
    id: text('id').primaryKey(),
    notebookId: text('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    body: text('body').notNull(),
    citationsJson: text('citations_json').notNull().default('[]'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull()
  },
  (table) => [index('notebook_messages_nb').on(table.notebookId, table.createdAt)]
)

/** Collaborative Infinite Whiteboard (0011). */

export const whiteboards = sqliteTable(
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
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [index('whiteboards_ws').on(table.workspaceId, table.moduleId, table.updatedAt)]
)

export const whiteboardSnapshots = sqliteTable(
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
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('whiteboard_snapshots_rev').on(table.whiteboardId, table.revision)]
)

export const whiteboardUpdates = sqliteTable(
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
    createdAt: text('created_at').notNull()
  },
  (table) => [uniqueIndex('whiteboard_updates_seq').on(table.whiteboardId, table.seq)]
)

export const whiteboardCards = sqliteTable(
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
    x: real('x').notNull().default(0),
    y: real('y').notNull().default(0),
    w: real('w').notNull().default(240),
    h: real('h').notNull().default(120),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('whiteboard_cards_elem').on(table.whiteboardId, table.elementId),
    index('whiteboard_cards_ref').on(table.refNodeId)
  ]
)

/** Multi-node hybrid federation, relay queue, conflicts & bundles (0012). */

export const federationPeers = sqliteTable(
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
    lastSyncedAt: text('last_synced_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    rotatedAt: text('rotated_at')
  },
  (table) => [
    uniqueIndex('federation_peers_workspace_id_peer_id_unique').on(table.workspaceId, table.peerId),
    index('federation_peers_ws').on(table.workspaceId, table.status)
  ]
)

export const federationQueue = sqliteTable(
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
    envelopeJson: text('envelope_json').notNull(),
    lamportClock: integer('lamport_clock').notNull().default(0),
    state: text('state', { enum: ['queued', 'in_flight', 'acked', 'failed'] })
      .notNull()
      .default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    lastError: text('last_error'),
    ackJson: text('ack_json'),
    ackedAt: text('acked_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull()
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

export const federationConflicts = sqliteTable(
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
    losingSnapshotJson: text('losing_snapshot_json').notNull(),
    status: text('status', { enum: ['open', 'resolved'] })
      .notNull()
      .default('open'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at')
  },
  (table) => [index('federation_conflicts_ws').on(table.workspaceId, table.nodeId, table.createdAt)]
)

export const federationBundles = sqliteTable(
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
    archiveResync: integer('archive_resync').notNull().default(0),
    summaryJson: text('summary_json').notNull().default('{}'),
    createdAt: text('created_at').notNull(),
    appliedAt: text('applied_at')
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

export const federationNodeIdentity = sqliteTable('federation_node_identity', {
  slot: text('slot').primaryKey(),
  nodeId: text('node_id').notNull(),
  ed25519PublicKey: text('ed25519_public_key').notNull(),
  ed25519PrivateKey: text('ed25519_private_key').notNull(),
  x25519PublicKey: text('x25519_public_key').notNull(),
  x25519PrivateKey: text('x25519_private_key').notNull(),
  encrypted: integer('encrypted').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull()
})

/** Documents & File Management Pipeline (0013). */

export const documents = sqliteTable(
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
    metadataJson: text('metadata_json').notNull().default('{}'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    updatedBy: text('updated_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    deletedAt: text('deleted_at')
  },
  (table) => [
    index('documents_ws_folder').on(table.workspaceId, table.moduleId, table.folderPath, table.deletedAt, table.updatedAt)
  ]
)

export const documentVersions = sqliteTable(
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
    previewJson: text('preview_json').notNull().default('{}'),
    createdBy: text('created_by')
      .notNull()
      .references(() => principals.id),
    createdAt: text('created_at').notNull()
  },
  (table) => [
    uniqueIndex('document_versions_doc_ver').on(table.documentId, table.versionNumber),
    index('document_versions_key').on(table.objectKey)
  ]
)

export const documentChunks = sqliteTable(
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
    embeddingJson: text('embedding_json').notNull().default('[]'),
    createdAt: text('created_at').notNull()
  },
  (table) => [
    index('document_chunks_doc').on(table.documentId, table.versionNumber, table.chunkIndex),
    index('document_chunks_scope').on(table.workspaceId, table.moduleId)
  ]
)

export const documentChunkSearch = sqliteTable('document_chunk_search', {
  chunkId: text('chunk_id').notNull(),
  content: text('content').notNull()
})

export const documentExtractions = sqliteTable(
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
    decidedAt: text('decided_at'),
    decisionNote: text('decision_note'),
    createdAt: text('created_at').notNull()
  },
  (table) => [
    index('document_extractions_doc').on(table.documentId, table.status, table.createdAt),
    index('document_extractions_ws').on(table.workspaceId, table.status)
  ]
)
