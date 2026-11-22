import { z } from 'zod'

const loopback = new Set(['127.0.0.1', '::1', 'localhost'])

/**
 * A DKG daemon reachable only over the loopback interface unless the operator
 * opts out: the node's HTTP API has no per-request scoping beyond the node's own
 * agent identity, so exposing it to a network is a deployment decision, not a default.
 */
const dkgUrl = z.url().refine(
  (raw) => {
    const host = new URL(raw).hostname
    return loopback.has(host)
  },
  { message: 'dkg.baseUrl must be loopback; set DKG_ALLOW_REMOTE=1 to override' }
)

export const configSchema = z.object({
  wikijs: z.object({
    baseUrl: z.url(),
    siteId: z.uuid(),
    /** Personal access token scoped to the pages this bridge may read. */
    token: z.string().min(20),
    /** Value of the Authorization header configured on the Wiki.js webhook. */
    webhookToken: z.string().min(16).optional(),
    pollIntervalMs: z.number().int().min(5_000).default(300_000)
  }),
  dkg: z.object({
    baseUrl: dkgUrl.default('http://127.0.0.1:9200'),
    contextGraphId: z.string().min(1),
    shareToSwm: z.boolean().default(true)
  }),
  bridge: z.object({
    dataDir: z.string().min(1).default('./data'),
    /**
     * Serialized RDF literal budget. The DKG safe ceiling is 60,000 Java
     * MUTF-8 bytes; 48 KiB leaves room for escaping and datatype suffixes.
     */
    chunkBudgetBytes: z.number().int().min(1_024).max(60_000).default(48 * 1024),
    /** Per-Knowledge-Asset ceiling for the bridge's own envelope. */
    maxKaBytes: z.number().int().min(65_536).default(3 * 1024 * 1024),
    dryRun: z.boolean().default(false)
  })
})

export type Config = z.infer<typeof configSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const raw = {
    wikijs: {
      baseUrl: env.WIKIJS_BASE_URL,
      siteId: env.WIKIJS_SITE_ID,
      token: env.WIKIJS_TOKEN,
      ...(env.WIKIJS_WEBHOOK_TOKEN ? { webhookToken: env.WIKIJS_WEBHOOK_TOKEN } : {}),
      ...(env.WIKIJS_POLL_INTERVAL_MS
        ? { pollIntervalMs: Number(env.WIKIJS_POLL_INTERVAL_MS) }
        : {})
    },
    dkg: {
      ...(env.DKG_BASE_URL ? { baseUrl: env.DKG_BASE_URL } : {}),
      contextGraphId: env.DKG_CONTEXT_GRAPH_ID,
      ...(env.DKG_SHARE_TO_SWM ? { shareToSwm: env.DKG_SHARE_TO_SWM !== '0' } : {})
    },
    bridge: {
      ...(env.BRIDGE_DATA_DIR ? { dataDir: env.BRIDGE_DATA_DIR } : {}),
      ...(env.BRIDGE_CHUNK_BUDGET_BYTES
        ? { chunkBudgetBytes: Number(env.BRIDGE_CHUNK_BUDGET_BYTES) }
        : {}),
      ...(env.BRIDGE_DRY_RUN ? { dryRun: env.BRIDGE_DRY_RUN === '1' } : {})
    }
  }

  const parsed = configSchema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ')
    throw new Error(`Invalid configuration: ${details}`)
  }
  return parsed.data
}
