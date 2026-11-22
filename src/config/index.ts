import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  BRIDGE_MODES,
  INBOUND_MODES,
  isFederatedApplyAllowed,
  normalizePath
} from '../domain/workspaces/policy.js'

/**
 * Scopes a bridge token may never hold. `manage:pages` alone would allow
 * clearing an edit lock, which the bridge must never do.
 */
export const FORBIDDEN_WIKIJS_SCOPES = [
  'manage:system',
  'manage:users',
  'manage:pages',
  'use:mcp'
] as const

/** Any `manage:*` scope is administrative; `use:mcp` is the wiki's own agent surface. */
export function isForbiddenWikiJsScope(scope: string): boolean {
  return scope.startsWith('manage:') || scope === 'use:mcp'
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export const URN_UUID_PATTERN =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const urnUuid = z.string().regex(URN_UUID_PATTERN, 'must be a urn:uuid value')

const httpUrl = z.url().refine(
  (raw) => {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:'
  },
  { message: 'must be an http(s) url' }
)

const endpointUrl = httpUrl.refine(
  (raw) => {
    const url = new URL(raw)
    return url.username === '' && url.password === ''
  },
  { message: 'must not embed credentials' }
)

export const wikijsConfigSchema = z.object({
  baseUrl: endpointUrl,
  siteId: z.uuid(),
  /** Personal access token. Never logged; see src/logger.ts redaction. */
  token: z.string().min(20),
  webhookToken: z.string().min(16).optional(),
  /** Declared token scopes, when the operator knows them. */
  scopes: z.array(z.string().min(1)).optional()
})

export const dkgConfigSchema = z.object({
  baseUrl: httpUrl.default('http://127.0.0.1:9200'),
  token: z.string().min(1),
  shareToSwm: z.boolean().default(true)
})

/**
 * The E2E-encrypted `/api/chat` channel is always available alongside per-node SWM
 * (FEASIBILITY_REPORT §3.1). `peers` names graph members for body-free manifests;
 * an empty list simply emits nothing.
 */
export const recoveryConfigSchema = z.object({
  peers: z.array(z.string().min(1)).default([])
})

/** Deployment-level privacy gate: unknown signals never export, and `deny` is absolute. */
export const privateConfigSchema = z
  .object({
    deny: z.array(z.string().min(1)).default([])
  })
  .default({ deny: [] })

/** A proposal is a suggestion, never a page write; limits apply before any PUT. */
export const proposalsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    maxBytes: z.number().int().min(1).default(262_144),
    routeInbound: z.boolean().default(true)
  })
  .default({ enabled: true, maxBytes: 262_144, routeInbound: true })

/** Direct writes stay off by default and, when on, are prefix-limited and interlocks. */
export const writeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    paths: z.array(z.string().min(1)).default([]),
    requireApprovalRules: z.boolean().default(true)
  })
  .default({ enabled: false, paths: [], requireApprovalRules: true })

export const workspaceConfigSchema = z.object({
  workspaceId: urnUuid,
  contextGraphId: z.string().min(1),
  /** Path prefixes this workspace may export. Empty means nothing is exported. */
  namespaces: z.array(z.string().min(1)).default([]),
  excludePaths: z.array(z.string().min(1)).default([]),
  /** Moving between mapped Context Graphs is a disclosure event unless listed. */
  allowCrossGraphMove: z.array(z.string().min(1)).default([]),
  pollIntervalMs: z.number().int().min(5_000).default(300_000),
  wikijs: wikijsConfigSchema,
  dkg: dkgConfigSchema
})

export const configSchema = z
  .object({
    dataDir: z.string().min(1).default('./data'),
    /** Deployment shape: Mode A `shared`, Mode B `protected`, Mode C `federated`. */
    mode: z.enum(BRIDGE_MODES).default('shared'),
    /**
     * Inbound policy. Mode A/B retain verified remote revisions for review and never
     * write to Wiki.js; only Mode C may apply them (ADR-0011).
     */
    inbound: z
      .object({
        mode: z.enum(INBOUND_MODES).default('proposals-only'),
        automaticPublishing: z.literal(false).default(false)
      })
      .default({ mode: 'proposals-only', automaticPublishing: false }),
    /** Serialized RDF literal budget; 48 KiB keeps room under the 60,000-byte ceiling. */
    chunkBudgetBytes: z.number().int().min(1_024).max(60_000).default(48 * 1024),
    maxKaBytes: z.number().int().min(65_536).default(3 * 1024 * 1024),
    /** Per-scan page cap; a stopped scan resumes from the persisted cursor. */
    maxScanPages: z.number().int().min(1).default(5_000),
    /** Outbox depth cap; above it captures are skipped and the poller takes over. */
    maxOutboxDepth: z.number().int().min(1).default(5_000),
    /** DKG share is the slowest step; the global drain concurrency cap. */
    outboxConcurrency: z.number().int().min(1).max(16).default(4),
    recovery: recoveryConfigSchema.default({ peers: [] }),
    private: privateConfigSchema,
    proposals: proposalsConfigSchema,
    write: writeConfigSchema,
    /** Off by default: a DKG node on a network interface is an operator decision. */
    allowRemote: z.boolean().default(false),
    /** When true (the default), `sync` only plans and never writes to DKG. */
    dryRun: z.boolean().default(true),
    workspaces: z.array(workspaceConfigSchema).min(1)
  })
  .superRefine((config, ctx) => {
    const workspaceIds = new Set<string>()
    const siteGraphs = new Set<string>()
    const prefixes = new Set<string>()

    if (
      config.inbound.mode === 'federated-apply' &&
      !isFederatedApplyAllowed(config.mode, config.inbound.mode)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['inbound', 'mode'],
        message: `federated-apply requires mode "federated", not "${config.mode}"`
      })
    }

    for (const [index, workspace] of config.workspaces.entries()) {
      const at = ['workspaces', index] as const

      if (workspaceIds.has(workspace.workspaceId)) {
        ctx.addIssue({ code: 'custom', path: [...at, 'workspaceId'], message: 'duplicate workspaceId' })
      }
      workspaceIds.add(workspace.workspaceId)

      const siteGraph = `${workspace.wikijs.siteId}\u0000${workspace.contextGraphId}`
      if (siteGraphs.has(siteGraph)) {
        ctx.addIssue({
          code: 'custom',
          path: [...at, 'contextGraphId'],
          message: 'duplicate (siteId, contextGraphId) mapping'
        })
      }
      siteGraphs.add(siteGraph)

      for (const scope of workspace.wikijs.scopes ?? []) {
        if (isForbiddenWikiJsScope(scope)) {
          ctx.addIssue({
            code: 'custom',
            path: [...at, 'wikijs', 'scopes'],
            message: `refusing forbidden scope ${scope}`
          })
        }
      }

      for (const prefix of workspace.namespaces) {
        const normalized = normalizePath(prefix)
        if (prefixes.has(normalized)) {
          ctx.addIssue({
            code: 'custom',
            path: [...at, 'namespaces'],
            message: `duplicate namespace prefix ${normalized}`
          })
        }
        prefixes.add(normalized)
      }
    }
  })

export type Config = z.infer<typeof configSchema>
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>

/**
 * Parse an already-read configuration object; errors list paths, never values.
 * `DKG_ALLOW_REMOTE=1` is the environment opt-out for loopback-only DKG access.
 */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid configuration: ${details}`)
  }

  const allowRemote = parsed.data.allowRemote || env.DKG_ALLOW_REMOTE === '1'
  const config: Config = { ...parsed.data, allowRemote }

  for (const [index, workspace] of config.workspaces.entries()) {
    if (allowRemote) continue
    const host = new URL(workspace.dkg.baseUrl).hostname
    if (!loopbackHosts.has(host)) {
      throw new Error(
        `Invalid configuration: workspaces.${index}.dkg.baseUrl: must be loopback; ` +
          'set allowRemote: true or DKG_ALLOW_REMOTE=1 to override'
      )
    }
  }

  return config
}

export function configPathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.WIKIJS_DKG_CONFIG ?? 'wikijs-dkg.config.json'
}

export function loadConfig(
  options: { configPath?: string; env?: NodeJS.ProcessEnv } = {}
): Config {
  const env = options.env ?? process.env
  const path = options.configPath ?? configPathFromEnv(env)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new Error(
      code === 'ENOENT' ? `Configuration file not found: ${path}` : `Cannot read configuration: ${path}`
    )
  }
  return parseConfig(raw, env)
}

/** Single-workspace fallback for smoke runs and local one-site deployments. */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const rawPoll = env.WIKIJS_POLL_INTERVAL_MS
  const pollIntervalMs = rawPoll === undefined ? undefined : Number(rawPoll)
  if (pollIntervalMs !== undefined && !Number.isFinite(pollIntervalMs)) {
    throw new Error('Invalid configuration: WIKIJS_POLL_INTERVAL_MS must be a number')
  }
  return parseConfig(
    {
      ...(env.BRIDGE_DATA_DIR ? { dataDir: env.BRIDGE_DATA_DIR } : {}),
      ...(env.BRIDGE_MODE ? { mode: env.BRIDGE_MODE } : {}),
      ...(env.BRIDGE_INBOUND_MODE
        ? { inbound: { mode: env.BRIDGE_INBOUND_MODE } }
        : {}),
      ...(env.BRIDGE_DRY_RUN ? { dryRun: env.BRIDGE_DRY_RUN !== '0' } : {}),
      ...(env.DKG_ALLOW_REMOTE === '1' ? { allowRemote: true } : {}),
      workspaces: [
        {
          workspaceId: env.WIKIJS_WORKSPACE_ID,
          contextGraphId: env.DKG_CONTEXT_GRAPH_ID,
          ...(env.WIKIJS_NAMESPACES ? { namespaces: env.WIKIJS_NAMESPACES.split(',') } : {}),
          ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
          wikijs: {
            baseUrl: env.WIKIJS_BASE_URL,
            siteId: env.WIKIJS_SITE_ID,
            token: env.WIKIJS_TOKEN,
            ...(env.WIKIJS_WEBHOOK_TOKEN ? { webhookToken: env.WIKIJS_WEBHOOK_TOKEN } : {})
          },
          dkg: {
            ...(env.DKG_BASE_URL ? { baseUrl: env.DKG_BASE_URL } : {}),
            token: env.DKG_TOKEN,
            ...(env.DKG_SHARE_TO_SWM ? { shareToSwm: env.DKG_SHARE_TO_SWM !== '0' } : {})
          }
        }
      ]
    },
    env
  )
}
