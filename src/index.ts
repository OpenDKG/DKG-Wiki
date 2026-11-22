import { loadConfig } from './config.js'
import { logger } from './logger.js'

const config = loadConfig()

logger.info(
  {
    wiki: config.wikijs.baseUrl,
    siteId: config.wikijs.siteId,
    dkg: config.dkg.baseUrl,
    contextGraphId: config.dkg.contextGraphId,
    chunkBudgetBytes: config.bridge.chunkBudgetBytes,
    dryRun: config.bridge.dryRun
  },
  'wikijs-dkg configured; ingest and sync workers land with the Phase 1 issues'
)
