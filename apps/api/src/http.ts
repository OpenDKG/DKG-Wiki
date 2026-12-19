// SPDX-License-Identifier: GPL-3.0-or-later
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  AiSettingsStore,
  DocumentStore,
  FederationStore,
  GithubObjectRow,
  GithubRepositoryRow,
  GithubStore,
  IdentityStore,
  LedgerStore,
  MemoryStore,
  NodeStore,
  NotebookStore,
  NoteStore,
  PrincipalRow,
  ProposalStore,
  TaskStore,
  TeamStore,
  WhiteboardStore
} from '@opendkg/db'
import type { FederationSyncEngine, GraphComputerClient, MemoryService } from '@opendkg/dkg-memory'
import type { GithubAction, GithubObjectDetails, GithubReconciler, ProjectedObject } from '@opendkg/github'
import type { Action } from '@opendkg/identity'
import type { PresenceTracker } from './presence.js'
import type { NoteEnricher } from './enrichment.js'
import type { ObjectStorage } from './storage.js'
import type { WhiteboardHub } from './whiteboard-hub.js'
import type { EmbeddingProvider, LlmProvider } from './ai-provider.js'
import type { AiRuntime } from './ai-runtime.js'

export interface GithubActionExecutionInput {
  workspaceId: string
  action: GithubAction
  repoFullName: string
  targetNumber: number | null
  payload: Record<string, unknown>
  principal: PrincipalRow
}

export interface ApiOptions {
  readonly version: string
  readonly store: NodeStore
  readonly identity: IdentityStore
  readonly teams: TeamStore
  readonly proposals: ProposalStore
  readonly tasks: TaskStore
  readonly github: GithubStore
  readonly ledger: LedgerStore
  readonly notes?: NoteStore
  readonly noteEnricher?: NoteEnricher
  readonly llmProvider?: LlmProvider | null
  readonly embeddingProvider?: EmbeddingProvider | null
  /** Workspace/module `llm_egress_policy`, consent and encrypted BYOK keys. Absent = `local_only` everywhere. */
  readonly aiSettings?: AiSettingsStore
  /** Pre-built runtime (tests); otherwise assembled from `aiSettings`, the providers above and the env master secret. */
  readonly aiRuntime?: AiRuntime
  readonly memory?: MemoryService
  readonly memoryStore?: MemoryStore
  readonly federation?: FederationStore
  readonly federationEngine?: FederationSyncEngine
  /** Dedicated node-to-node bearer token accepted by `/relay` and forwarded only to explicitly allowlisted relay hosts (or loopback in dev). */
  readonly federationRelayToken?: string
  /** Hostnames/hosts/origins allowed to receive outbound `FEDERATION_RELAY_TOKEN` headers. */
  readonly federationRelayAllowedHosts?: string[]
  /** Opt-in dev flag allowing plain HTTP/loopback federation relay URLs and explicit admin `allowUnverified` pushes. */
  readonly allowInsecureFederationDev?: boolean
  /** Optional one-time setup token required for non-loopback first-run bootstrap requests. */
  readonly bootstrapToken?: string
  /** Optional canonical external base URL (e.g. `https://wiki-mcp.example.com`) for OAuth/MCP discovery metadata. */
  readonly publicUrl?: string
  /** Optional allowlist of external hostnames accepted when inferring HTTPS origin from `Host`. */
  readonly publicAllowedHosts?: string[]
  /** When true, proxied/non-loopback requests can only reach MCP, OAuth discovery/flows, and /healthz (404 elsewhere). */
  readonly publicMcpOnly?: boolean
  /** Registration policy for POST /api/v1/auth/register after initial bootstrap. Defaults to `'personal_workspace'`. */
  readonly registrationMode?: 'personal_workspace' | 'community_viewer' | 'closed' | 'legacy_join_first'
  /** Target workspace ID used when `registrationMode === 'community_viewer'` or community swarm mission dispatch. */
  readonly communityWorkspaceId?: string
  /** Optional shared bearer secret enabling one-way mission dispatch from an external Admin Pipeline. */
  readonly swarmDispatchSecret?: string
  /** Optional external DKG Swarm Community Hub URL for `dispatch_community_mission` workflow steps. */
  readonly communityHubUrl?: string
  /** Optional directory for persisting thin-layer relay settings and cached Blackbox ruleset. */
  readonly relayDataDir?: string
  /** Optional initial DKG transport mode (defaults to `'cloud-relay'`). */
  readonly initialDkgTransportMode?: 'cloud-relay' | 'byo-remote' | 'local-node'
  /** Optional initial OpenDKG Cloud Relay URL (defaults to `https://relay.opendkg.org`). */
  readonly initialRelayUrl?: string
  /** Optional fetch implementation override for relay health/ruleset calls in tests. */
  readonly relayFetch?: typeof fetch
  /** Optional overrides for ToS-safe AI harness auto-detection (used in tests). */
  readonly aiHarnessDetectOptions?: {
    apiBaseUrl?: string
    workspaceDir?: string
    fetchImpl?: typeof fetch
    commandExistsFn?: (cmd: string) => boolean
    homeDir?: string
    env?: NodeJS.ProcessEnv
  }
  readonly notebooks?: NotebookStore
  readonly whiteboards?: WhiteboardStore
  readonly whiteboardHub?: WhiteboardHub
  readonly documents?: DocumentStore
  readonly storage?: ObjectStorage
  readonly presence?: PresenceTracker
  /** Optional provider for syncing a linked GitHub repository's issues & PRs. */
  readonly githubSyncProvider?: (repo: GithubRepositoryRow) => Promise<ProjectedObject[]>
  /** Optional provider for fetching on-demand issue/PR details & comments. */
  readonly githubDetailsProvider?: (repo: GithubRepositoryRow, object: GithubObjectRow) => Promise<GithubObjectDetails>
  /** Optional GitHub reconciler instance managing rate-limit budget and ETag cache. */
  readonly githubReconciler?: GithubReconciler
  /** Optional DKG v10.1.2 Graph Computer client (with local WASM fallback). */
  readonly graphComputer?: GraphComputerClient
  /** Optional executor for outbound GitHub actions once RBAC & capability checks pass. */
  readonly githubActionExecutor?: (input: GithubActionExecutionInput) => Promise<unknown>
  /** Webhook secret; without it the endpoint refuses rather than trusting a payload. */
  readonly githubSecret?: string
  readonly corsOrigin?: string
  readonly isReady?: () => boolean | Promise<boolean>
  readonly bus?: {
    publish(event: unknown): void
    publishTelemetry?(telemetry: unknown): void
  }
}

export type ReadableScopeResult =
  | { ok: true; moduleId?: string; allowedModuleIds?: string[] }
  | { ok: false }

export interface RouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: string[]
  readonly principal: PrincipalRow | null
  readonly options: ApiOptions
  readonly presence: PresenceTracker
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly resolveReadableScope?: (
    workspaceId: string,
    requestedModuleId?: string | null
  ) => Promise<ReadableScopeResult>
  readonly publishLatest: (workspaceId: string) => Promise<void>
  readonly getGithubReconciler?: () => GithubReconciler
  readonly getGraphComputer?: () => GraphComputerClient
}

const MAX_BODY_BYTES = 1024 * 1024

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers
  })
  response.end(payload)
}

export function sendProblem(
  response: ServerResponse,
  status: number,
  code: string,
  title: string,
  detail?: string
): void {
  const payload = JSON.stringify({ type: 'about:blank', title, status, code, detail })
  response.writeHead(status, {
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  response.end(payload)
}

export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large')
    chunks.push(buffer)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Webhook signatures cover the exact bytes, so they are read as text first. */
export async function readRawBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function asRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

export function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`missing_${key}`)
  return value
}

export function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

export function optionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`invalid_${key}`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

export function parsePositiveLimit(raw: string | null, fallback = 50, max = 500): number {
  if (raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) return fallback
  return Math.min(n, max)
}

export function parseOffset(raw: string | null): number {
  if (raw === null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) return 0
  return n
}
