// SPDX-License-Identifier: GPL-3.0-or-later
import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PrincipalRow } from '@opendkg/db'
import {
  assertSafeRelayUrl,
  CloudflareRelayDkgAdapter,
  DEFAULT_WIKI_RELAY_URL,
  RelayRulesetSync,
  type CachedBlackboxRuleset,
  type DkgTransportMode,
  type RelayHealthSnapshot
} from '@opendkg/dkg-memory'
import { asRecord, optionalString, readJsonBody, sendJson, sendProblem } from '../http.js'

const VALID_MODES = new Set<DkgTransportMode>(['cloud-relay', 'byo-remote', 'local-node'])
const SETTINGS_FILENAME = 'relay-settings.json'

export interface RelaySettingsState {
  dkgTransportMode: DkgTransportMode
  dkgRelayUrl: string
  remoteDkgUrl: string
}

export interface RelayControllerOptions {
  dataDir?: string
  initialMode?: DkgTransportMode
  initialRelayUrl?: string
  initialRemoteDkgUrl?: string
  fetchImpl?: typeof fetch
}

export interface RelayController {
  getSettings(): RelaySettingsState
  updateSettings(patch: Partial<RelaySettingsState>): RelaySettingsState
  getStatus(): Promise<{
    dkgTransportMode: DkgTransportMode
    dkgRelayUrl: string
    remoteDkgUrl: string
    relay: RelayHealthSnapshot
    blackboxRuleset: CachedBlackboxRuleset | null
  }>
  syncRuleset(): Promise<{
    ok: boolean
    updated: boolean
    rulesCount: number
    snapshot: CachedBlackboxRuleset | null
    error?: string
  }>
}

export function createRelayController(options: RelayControllerOptions = {}): RelayController {
  const settingsPath = options.dataDir ? path.join(options.dataDir, SETTINGS_FILENAME) : undefined
  const state: RelaySettingsState = {
    dkgTransportMode: options.initialMode ?? 'cloud-relay',
    dkgRelayUrl: assertSafeRelayUrl(options.initialRelayUrl || DEFAULT_WIKI_RELAY_URL),
    remoteDkgUrl: options.initialRemoteDkgUrl?.trim() ?? ''
  }

  if (settingsPath && fs.existsSync(settingsPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Partial<RelaySettingsState>
      if (saved.dkgTransportMode && VALID_MODES.has(saved.dkgTransportMode)) {
        state.dkgTransportMode = saved.dkgTransportMode
      }
      if (typeof saved.dkgRelayUrl === 'string' && saved.dkgRelayUrl.trim()) {
        state.dkgRelayUrl = assertSafeRelayUrl(saved.dkgRelayUrl)
      }
      if (typeof saved.remoteDkgUrl === 'string') {
        state.remoteDkgUrl = saved.remoteDkgUrl.trim()
      }
    } catch {
      // Ignore corrupt local settings file; defaults stay safe.
    }
  }

  let relayAdapter = new CloudflareRelayDkgAdapter({
    relayUrl: state.dkgRelayUrl,
    fetchImpl: options.fetchImpl
  })
  const rulesetSync = new RelayRulesetSync({
    dataDir: options.dataDir,
    relayUrl: state.dkgRelayUrl,
    fetchImpl: options.fetchImpl
  })

  const persist = () => {
    if (!settingsPath) return
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
      const tmp = `${settingsPath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
      fs.renameSync(tmp, settingsPath)
    } catch {
      // Best-effort local persistence.
    }
  }

  return {
    getSettings() {
      return { ...state }
    },

    updateSettings(patch) {
      if (patch.dkgTransportMode !== undefined) {
        if (!VALID_MODES.has(patch.dkgTransportMode)) {
          throw new Error('invalid_dkg_transport_mode')
        }
        state.dkgTransportMode = patch.dkgTransportMode
      }
      if (patch.dkgRelayUrl !== undefined && patch.dkgRelayUrl.trim().length > 0) {
        state.dkgRelayUrl = assertSafeRelayUrl(patch.dkgRelayUrl)
        relayAdapter = new CloudflareRelayDkgAdapter({
          relayUrl: state.dkgRelayUrl,
          fetchImpl: options.fetchImpl
        })
        rulesetSync.setRelayUrl(state.dkgRelayUrl)
      }
      if (patch.remoteDkgUrl !== undefined) {
        const trimmed = patch.remoteDkgUrl.trim()
        state.remoteDkgUrl = trimmed.length > 0 ? assertSafeRelayUrl(trimmed) : ''
      }
      persist()
      return { ...state }
    },

    async getStatus() {
      if (state.dkgTransportMode === 'cloud-relay') {
        const relay = await relayAdapter.checkHealth()
        return {
          ...state,
          relay,
          blackboxRuleset: rulesetSync.getSnapshot()
        }
      }
      // In byo-remote or local-node mode, do NOT probe 127.0.0.1:9200 or relay unless asked.
      return {
        ...state,
        relay: {
          ok: true,
          relayUrl: state.dkgTransportMode === 'byo-remote' ? state.remoteDkgUrl || state.dkgRelayUrl : 'http://127.0.0.1:9200',
          service: state.dkgTransportMode,
          checkedAt: new Date().toISOString()
        },
        blackboxRuleset: rulesetSync.getSnapshot()
      }
    },

    async syncRuleset() {
      const result = await rulesetSync.syncNow()
      return {
        ...result,
        snapshot: rulesetSync.getSnapshot()
      }
    }
  }
}

export async function handleRelayRoutes(input: {
  request: IncomingMessage
  response: ServerResponse
  url: URL
  principal: PrincipalRow | null
  relayController: RelayController
}): Promise<boolean> {
  const { request, response, url, principal, relayController } = input

  if (url.pathname === '/api/v1/relay/status' && request.method === 'GET') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const status = await relayController.getStatus()
    sendJson(response, 200, status)
    return true
  }

  if (url.pathname === '/api/v1/relay/settings' && (request.method === 'PATCH' || request.method === 'PUT')) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    if (principal.kind !== 'human') {
      sendProblem(response, 403, 'forbidden', 'Only human principals may change relay transport settings')
      return true
    }
    try {
      const body = asRecord(await readJsonBody(request))
      const dkgTransportMode = optionalString(body, 'dkgTransportMode') as DkgTransportMode | undefined
      const dkgRelayUrl = optionalString(body, 'dkgRelayUrl')
      const remoteDkgUrl = optionalString(body, 'remoteDkgUrl')
      relayController.updateSettings({
        ...(dkgTransportMode !== undefined ? { dkgTransportMode } : {}),
        ...(dkgRelayUrl !== undefined ? { dkgRelayUrl } : {}),
        ...(remoteDkgUrl !== undefined ? { remoteDkgUrl } : {})
      })
      const status = await relayController.getStatus()
      sendJson(response, 200, status)
    } catch (err) {
      sendProblem(response, 400, 'invalid_relay_settings', err instanceof Error ? err.message : String(err))
    }
    return true
  }

  if (url.pathname === '/api/v1/relay/sync-ruleset' && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }
    const result = await relayController.syncRuleset()
    sendJson(response, 200, result)
    return true
  }

  return false
}
