// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type HarnessId =
  | 'opencode'
  | 'claude-code'
  | 'cursor'
  | 'windsurf'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'openchamber'
  | 'openbot'
  | 'vscode-copilot'
  | 'ollama'

export type HarnessTosPolicy = 'official-mcp-auto' | 'manual-snippet' | 'local-api-only'

export interface HarnessStatus {
  id: HarnessId
  name: string
  detected: boolean
  running: boolean
  connected: boolean
  canAutoConnect: boolean
  tosPolicy: HarnessTosPolicy
  tosNote: string
  detectionSource: string[]
  configPath: string
  detectedModel: string | null
  availableModels: string[]
  mcpSupported: boolean
  mcpSnippet: string
}

export interface ApiKeyProviderInfo {
  id: 'openrouter' | 'anthropic' | 'gemini' | 'openai' | 'deepseek' | 'ollama'
  name: string
  envVar: string
  configured: boolean
  requiresApiKey: boolean
}

export interface DetectHarnessesOptions {
  apiBaseUrl?: string
  workspaceDir?: string
  fetchImpl?: typeof fetch
  commandExistsFn?: (cmd: string) => boolean
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

export interface DetectHarnessesResult {
  checkedAt: string
  autoDetectedHarnessId: HarnessId | null
  autoDetectedModel: string | null
  harnesses: HarnessStatus[]
  apiKeyProviders: ApiKeyProviderInfo[]
}

export interface HarnessSelectionState {
  activeHarnessId: HarnessId | null
  selectedModel: string | null
}

const VALID_HARNESS_IDS = new Set<HarnessId>([
  'opencode',
  'claude-code',
  'cursor',
  'windsurf',
  'codex',
  'antigravity',
  'gemini-cli',
  'openchamber',
  'openbot',
  'vscode-copilot',
  'ollama'
])

export function isValidHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && VALID_HARNESS_IDS.has(value as HarnessId)
}

function defaultCommandExists(cmd: string): boolean {
  try {
    const locator = process.platform === 'win32' ? 'where' : 'which'
    execFileSync(locator, [cmd], {
      timeout: 350,
      stdio: 'ignore',
      windowsHide: true
    })
    return true
  } catch {
    return false
  }
}

function stripJsonc(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1')
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return null
    const parsed = JSON.parse(filePath.endsWith('.jsonc') ? stripJsonc(raw) : raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function readTomlModels(filePath: string): { primary: string | null; all: string[] } {
  try {
    if (!fs.existsSync(filePath)) return { primary: null, all: [] }
    const raw = fs.readFileSync(filePath, 'utf8')
    const matches = Array.from(raw.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm))
      .map((m) => m[1]?.trim() || '')
      .filter(Boolean)
    const unique = Array.from(new Set(matches))
    return { primary: unique[0] ?? null, all: unique }
  } catch {
    return { primary: null, all: [] }
  }
}

function extractModelsFromJson(data: Record<string, unknown> | null): string[] {
  if (!data) return []
  const models: string[] = []
  const push = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) models.push(val.trim())
  }
  push(data.model)
  push(data.small_model)
  push(data.defaultModel)
  if (data.model && typeof data.model === 'object' && !Array.isArray(data.model)) {
    const nested = data.model as Record<string, unknown>
    push(nested.name)
    push(nested.default)
  }
  if (Array.isArray(data.models)) {
    for (const item of data.models) push(item)
  }
  if (Array.isArray(data.availableModels)) {
    for (const item of data.availableModels) push(item)
  }
  // OpenCode supports both `provider` and `providers`: { "<providerId>": { models: { "<modelId>": {...} } } }
  for (const key of ['providers', 'provider'] as const) {
    const section = data[key]
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      for (const [provId, provVal] of Object.entries(section as Record<string, unknown>)) {
        if (!provVal || typeof provVal !== 'object' || Array.isArray(provVal)) continue
        const provRec = provVal as Record<string, unknown>
        if (provRec.models && typeof provRec.models === 'object' && !Array.isArray(provRec.models)) {
          for (const modelId of Object.keys(provRec.models as Record<string, unknown>)) {
            push(`${provId}/${modelId}`)
          }
        }
        // Include standard OpenCode Go Flash model alongside custom opencode-go entries when opencode-go is configured
        if (provId === 'opencode-go') {
          push('opencode-go/deepseek-v4.1-flash')
        }
      }
    }
  }
  return Array.from(new Set(models))
}

function extractModelFromJson(data: Record<string, unknown> | null): string | null {
  if (!data) return null
  if (typeof data.model === 'string' && data.model.trim()) return data.model.trim()
  if (data.model && typeof data.model === 'object' && !Array.isArray(data.model)) {
    const nested = data.model as Record<string, unknown>
    if (typeof nested.name === 'string' && nested.name.trim()) return nested.name.trim()
    if (typeof nested.default === 'string' && nested.default.trim()) return nested.default.trim()
  }
  if (typeof data.defaultModel === 'string' && data.defaultModel.trim()) return data.defaultModel.trim()
  return null
}

async function probeJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = 350
): Promise<{ ok: boolean; data: Record<string, unknown> | null }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: controller.signal })
    if (!res.ok) return { ok: false, data: null }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return { ok: true, data }
  } catch {
    return { ok: false, data: null }
  } finally {
    clearTimeout(timer)
  }
}

function isConnectedInJson(configPath: string, topKey: string): boolean {
  if (!topKey) return false
  const parsed = safeReadJson(configPath)
  if (!parsed) return false
  const section = parsed[topKey]
  if (!section || typeof section !== 'object' || Array.isArray(section)) return false
  return Object.prototype.hasOwnProperty.call(section, 'opendkg-workspace')
}

function buildStdioMcpSnippet(id: HarnessId, apiBaseUrl: string, workspaceDir: string): string {
  const cleanDir = workspaceDir.replace(/\\/g, '/')
  if (id === 'codex') {
    return [
      '[mcp_servers.opendkg-workspace]',
      'command = "pnpm"',
      `args = ["--dir", "${cleanDir}", "exec", "tsx", "packages/mcp/src/main.ts"]`,
      '',
      '[mcp_servers.opendkg-workspace.env]',
      `OPENDKG_API_URL = "${apiBaseUrl}"`,
      'OPENDKG_TOKEN = "<YOUR_OPD_TOKEN>"'
    ].join('\n')
  }
  if (id === 'opencode' || id === 'openchamber') {
    return JSON.stringify(
      {
        mcp: {
          'opendkg-workspace': {
            type: 'local',
            command: ['pnpm', '--dir', cleanDir, 'exec', 'tsx', 'packages/mcp/src/main.ts'],
            environment: {
              OPENDKG_API_URL: apiBaseUrl,
              OPENDKG_TOKEN: '<YOUR_OPD_TOKEN>'
            }
          }
        }
      },
      null,
      2
    )
  }
  const topKey = id === 'vscode-copilot' ? 'servers' : 'mcpServers'
  return JSON.stringify(
    {
      [topKey]: {
        'opendkg-workspace': {
          command: 'pnpm',
          args: ['--dir', cleanDir, 'exec', 'tsx', 'packages/mcp/src/main.ts'],
          env: {
            OPENDKG_API_URL: apiBaseUrl,
            OPENDKG_TOKEN: '<YOUR_OPD_TOKEN>'
          }
        }
      }
    },
    null,
    2
  )
}

function configPathFor(id: HarnessId, home: string): string {
  switch (id) {
    case 'opencode':
    case 'openchamber':
      return path.join(home, '.config', 'opencode', 'opencode.json')
    case 'claude-code':
      return path.join(home, '.claude.json')
    case 'cursor':
      return path.join(home, '.cursor', 'mcp.json')
    case 'windsurf':
      return path.join(home, '.codeium', 'windsurf', 'mcp_config.json')
    case 'codex':
      return path.join(home, '.codex', 'config.toml')
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json')
    case 'gemini-cli':
      return path.join(home, '.gemini', 'settings.json')
    case 'openbot':
      return path.join(home, '.openbot', 'mcp.json')
    case 'vscode-copilot':
      return '.vscode/mcp.json'
    case 'ollama':
      return 'http://127.0.0.1:11434'
  }
}

function topKeyFor(id: HarnessId): string {
  if (id === 'opencode' || id === 'openchamber') return 'mcp'
  if (id === 'vscode-copilot') return 'servers'
  if (id === 'codex' || id === 'ollama') return ''
  return 'mcpServers'
}

/**
 * ToS-safe AI harness & model auto-detector.
 * Only checks standard CLI binaries, public user config paths, and local loopback
 * health endpoints. Never reads OAuth tokens, browser cookies, or private APIs.
 */
export async function detectAiHarnesses(
  options: DetectHarnessesOptions = {}
): Promise<DetectHarnessesResult> {
  const apiBaseUrl = (options.apiBaseUrl ?? 'http://127.0.0.1:3929').replace(/\/+$/, '')
  const workspaceDir = options.workspaceDir ?? process.cwd()
  const fetchImpl = options.fetchImpl ?? fetch
  const commandExists = options.commandExistsFn ?? defaultCommandExists
  const home = options.homeDir ?? os.homedir()
  const env = options.env ?? process.env

  const opencodeBase = (env.OPENCODE_URL?.trim() || 'http://127.0.0.1:4096').replace(/\/+$/, '')
  const ollamaBase = (env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434').replace(/\/+$/, '')

  const [opencodeHealth, ollamaTags] = await Promise.all([
    probeJson(`${opencodeBase}/global/health`, fetchImpl, 350),
    probeJson(`${ollamaBase}/api/tags`, fetchImpl, 350)
  ])

  const ollamaModels: string[] = Array.isArray(ollamaTags.data?.models)
    ? (ollamaTags.data.models as Array<{ name?: unknown }>)
        .map((m) => (typeof m?.name === 'string' ? m.name.trim() : ''))
        .filter(Boolean)
    : []

  const opencodeConfigJsonc = safeReadJson(path.join(home, '.config', 'opencode', 'opencode.jsonc'))
  const opencodeConfigJson = safeReadJson(configPathFor('opencode', home))
  const opencodeStateModel = safeReadJson(path.join(home, '.local', 'state', 'opencode', 'model.json'))
  const opencodeAvailableModels = Array.from(
    new Set([
      ...extractModelsFromJson(opencodeConfigJsonc),
      ...extractModelsFromJson(opencodeConfigJson),
      ...extractModelsFromJson(opencodeStateModel)
    ])
  )
  const opencodeModel =
    extractModelFromJson(opencodeConfigJsonc) ??
    extractModelFromJson(opencodeConfigJson) ??
    opencodeAvailableModels[0] ??
    null

  const claudeSettings = safeReadJson(path.join(home, '.claude', 'settings.json'))
  const claudeAvailableModels = extractModelsFromJson(claudeSettings)
  const claudeModel = extractModelFromJson(claudeSettings) ?? claudeAvailableModels[0] ?? null

  const geminiSettings = safeReadJson(path.join(home, '.gemini', 'settings.json'))
  const geminiAvailableModels = extractModelsFromJson(geminiSettings)
  const geminiModel = extractModelFromJson(geminiSettings) ?? geminiAvailableModels[0] ?? null

  const codexToml = readTomlModels(path.join(home, '.codex', 'config.toml'))
  const codexModel = codexToml.primary
  const codexAvailableModels = codexToml.all

  const defs: Array<{
    id: HarnessId
    name: string
    bins: string[]
    dirs: string[]
    tosPolicy: HarnessTosPolicy
    tosNote: string
    running?: boolean
    detectedModel?: string | null
    availableModels?: string[]
  }> = [
    {
      id: 'opencode',
      name: 'OpenCode',
      bins: ['opencode'],
      dirs: [path.join(home, '.config', 'opencode')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: reads model & writes official MCP config (~/.config/opencode/opencode.json).',
      running: opencodeHealth.ok,
      detectedModel: opencodeModel,
      availableModels: opencodeAvailableModels
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      bins: ['claude'],
      dirs: [path.join(home, '.claude')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: reads ~/.claude/settings.json model & registers official MCP entry in ~/.claude.json.',
      detectedModel: claudeModel,
      availableModels: claudeAvailableModels
    },
    {
      id: 'antigravity',
      name: 'Antigravity (AGY)',
      bins: ['agy'],
      dirs: [path.join(home, '.gemini', 'antigravity')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: registers official user MCP config (~/.gemini/antigravity/mcp_config.json).',
      detectedModel: geminiModel,
      availableModels: geminiAvailableModels
    },
    {
      id: 'cursor',
      name: 'Cursor',
      bins: ['cursor'],
      dirs: [path.join(home, '.cursor')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: updates official ~/.cursor/mcp.json only.'
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      bins: ['windsurf'],
      dirs: [path.join(home, '.codeium', 'windsurf')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: updates official ~/.codeium/windsurf/mcp_config.json only.'
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      bins: ['codex'],
      dirs: [path.join(home, '.codex')],
      tosPolicy: 'manual-snippet',
      tosNote: 'ToS-safe: reads ~/.codex/config.toml model; copy TOML snippet manually to preserve comments.',
      detectedModel: codexModel,
      availableModels: codexAvailableModels
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      bins: ['gemini'],
      dirs: [path.join(home, '.gemini')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: reads ~/.gemini/settings.json model & registers official MCP entry.',
      detectedModel: geminiModel,
      availableModels: geminiAvailableModels
    },
    {
      id: 'openchamber',
      name: 'OpenChamber',
      bins: ['openchamber'],
      dirs: [path.join(home, '.config', 'openchamber')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: shares official OpenCode MCP config (~/.config/opencode/opencode.json).',
      detectedModel: opencodeModel,
      availableModels: opencodeAvailableModels
    },
    {
      id: 'openbot',
      name: 'OpenBot',
      bins: ['openbot'],
      dirs: [path.join(home, '.openbot')],
      tosPolicy: 'official-mcp-auto',
      tosNote: 'ToS-safe: writes official ~/.openbot/mcp.json only.'
    },
    {
      id: 'vscode-copilot',
      name: 'VS Code Copilot',
      bins: ['code'],
      dirs: [path.join(home, '.vscode')],
      tosPolicy: 'manual-snippet',
      tosNote: 'ToS-safe: paste JSON snippet into your project .vscode/mcp.json.'
    },
    {
      id: 'ollama',
      name: 'Ollama (Local LLM)',
      bins: ['ollama'],
      dirs: [path.join(home, '.ollama')],
      tosPolicy: 'local-api-only',
      tosNote: '100% local loopback HTTP API (127.0.0.1:11434); zero cloud egress.',
      running: ollamaTags.ok,
      detectedModel: ollamaModels[0] ?? null,
      availableModels: ollamaModels
    }
  ]

  const harnesses: HarnessStatus[] = defs.map((d) => {
    const sources: string[] = []
    for (const bin of d.bins) {
      if (commandExists(bin)) sources.push(`cli:${bin}`)
    }
    for (const dir of d.dirs) {
      if (fs.existsSync(dir)) sources.push(`dir:${path.basename(dir)}`)
    }
    if (d.running) sources.push('local-http')

    const cfgPath = configPathFor(d.id, home)
    const topKey = topKeyFor(d.id)
    const connected = isConnectedInJson(cfgPath, topKey)
    const detected = sources.length > 0 || connected

    return {
      id: d.id,
      name: d.name,
      detected,
      running: Boolean(d.running),
      connected,
      canAutoConnect: d.tosPolicy === 'official-mcp-auto',
      tosPolicy: d.tosPolicy,
      tosNote: d.tosNote,
      detectionSource: sources,
      configPath: cfgPath,
      detectedModel: d.detectedModel ?? null,
      availableModels: d.availableModels ?? (d.detectedModel ? [d.detectedModel] : []),
      mcpSupported: d.id !== 'ollama',
      mcpSnippet: d.id === 'ollama' ? '' : buildStdioMcpSnippet(d.id, apiBaseUrl, workspaceDir)
    }
  })

  // Auto-select priority: running harness with model -> detected harness with model -> any detected harness
  const best =
    harnesses.find((h) => h.running && h.detectedModel) ??
    harnesses.find((h) => h.detected && h.detectedModel) ??
    harnesses.find((h) => h.running) ??
    harnesses.find((h) => h.detected) ??
    null

  const apiKeyProviders: ApiKeyProviderInfo[] = [
    { id: 'ollama', name: 'Ollama (Local)', envVar: 'OLLAMA_HOST', configured: ollamaTags.ok || Boolean(env.OLLAMA_HOST), requiresApiKey: false },
    { id: 'openai', name: 'OpenAI', envVar: 'OPENAI_API_KEY', configured: Boolean(env.OPENAI_API_KEY), requiresApiKey: true },
    { id: 'anthropic', name: 'Anthropic', envVar: 'ANTHROPIC_API_KEY', configured: Boolean(env.ANTHROPIC_API_KEY), requiresApiKey: true },
    { id: 'gemini', name: 'Google Gemini', envVar: 'GEMINI_API_KEY', configured: Boolean(env.GEMINI_API_KEY), requiresApiKey: true },
    { id: 'openrouter', name: 'OpenRouter', envVar: 'OPENROUTER_API_KEY', configured: Boolean(env.OPENROUTER_API_KEY), requiresApiKey: true },
    { id: 'deepseek', name: 'DeepSeek', envVar: 'DEEPSEEK_API_KEY', configured: Boolean(env.DEEPSEEK_API_KEY), requiresApiKey: true }
  ]

  return {
    checkedAt: new Date().toISOString(),
    autoDetectedHarnessId: best?.id ?? null,
    autoDetectedModel: best?.detectedModel ?? null,
    harnesses,
    apiKeyProviders
  }
}

export function connectHarnessMcp(
  harnessId: HarnessId,
  options: { apiBaseUrl?: string; workspaceDir?: string; bearerToken?: string; homeDir?: string } = {}
): { ok: boolean; harnessId: HarnessId; configPath: string; message: string } {
  const home = options.homeDir ?? os.homedir()
  const configPath = configPathFor(harnessId, home)
  const topKey = topKeyFor(harnessId)
  if (!topKey || !path.isAbsolute(configPath)) {
    return {
      ok: false,
      harnessId,
      configPath,
      message: `${harnessId} uses manual snippet configuration or local HTTP API.`
    }
  }

  const apiBaseUrl = (options.apiBaseUrl ?? 'http://127.0.0.1:3929').replace(/\/+$/, '')
  const cleanDir = (options.workspaceDir ?? process.cwd()).replace(/\\/g, '/')
  const token = options.bearerToken?.trim() || '<YOUR_OPD_TOKEN>'

  const existing = safeReadJson(configPath) ?? {}
  const prevSection =
    existing[topKey] && typeof existing[topKey] === 'object' && !Array.isArray(existing[topKey])
      ? (existing[topKey] as Record<string, unknown>)
      : {}

  const entry =
    harnessId === 'opencode' || harnessId === 'openchamber'
      ? {
          type: 'local',
          command: ['pnpm', '--dir', cleanDir, 'exec', 'tsx', 'packages/mcp/src/main.ts'],
          environment: { OPENDKG_API_URL: apiBaseUrl, OPENDKG_TOKEN: token }
        }
      : {
          command: 'pnpm',
          args: ['--dir', cleanDir, 'exec', 'tsx', 'packages/mcp/src/main.ts'],
          env: { OPENDKG_API_URL: apiBaseUrl, OPENDKG_TOKEN: token }
        }

  const next = {
    ...existing,
    [topKey]: {
      ...prevSection,
      'opendkg-workspace': entry
    }
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  if (fs.existsSync(configPath)) {
    try {
      fs.copyFileSync(configPath, `${configPath}.opendkg.bak`)
    } catch {
      // Best-effort backup.
    }
  }
  const tmp = `${configPath}.${process.pid}.opendkg-tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, configPath)

  return {
    ok: true,
    harnessId,
    configPath,
    message: `Registered opendkg-workspace MCP server in ${configPath}.`
  }
}

export interface AiHarnessController {
  getState(): Promise<DetectHarnessesResult & HarnessSelectionState>
  updateSelection(patch: {
    activeHarnessId?: HarnessId | null
    selectedModel?: string | null
  }): Promise<DetectHarnessesResult & HarnessSelectionState>
  connectMcp(harnessId: HarnessId, bearerToken?: string): {
    ok: boolean
    harnessId: HarnessId
    configPath: string
    message: string
  }
}

export function createAiHarnessController(options: {
  dataDir?: string
  detectOptions?: DetectHarnessesOptions
} = {}): AiHarnessController {
  const filePath = options.dataDir ? path.join(options.dataDir, 'ai-harness-settings.json') : undefined
  const selection: HarnessSelectionState = {
    activeHarnessId: null,
    selectedModel: null
  }

  if (filePath && fs.existsSync(filePath)) {
    const saved = safeReadJson(filePath)
    if (saved) {
      if (isValidHarnessId(saved.activeHarnessId)) selection.activeHarnessId = saved.activeHarnessId
      if (typeof saved.selectedModel === 'string' && saved.selectedModel.trim()) {
        selection.selectedModel = saved.selectedModel.trim()
      }
    }
  }

  const persist = () => {
    if (!filePath) return
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const tmp = `${filePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(selection, null, 2), 'utf8')
      fs.renameSync(tmp, filePath)
    } catch {
      // Best-effort persistence.
    }
  }

  return {
    async getState() {
      const detected = await detectAiHarnesses(options.detectOptions)
      const effectiveHarnessId = selection.activeHarnessId ?? detected.autoDetectedHarnessId
      const matched = detected.harnesses.find((h) => h.id === effectiveHarnessId)
      const effectiveModel = selection.selectedModel ?? matched?.detectedModel ?? detected.autoDetectedModel
      return {
        ...detected,
        activeHarnessId: effectiveHarnessId,
        selectedModel: effectiveModel
      }
    },

    async updateSelection(patch) {
      const detected = await detectAiHarnesses(options.detectOptions)
      if (patch.activeHarnessId !== undefined) {
        if (patch.activeHarnessId !== null && !isValidHarnessId(patch.activeHarnessId)) {
          throw new Error('invalid_harness_id')
        }
        selection.activeHarnessId = patch.activeHarnessId
      }
      if (patch.selectedModel !== undefined) {
        selection.selectedModel = patch.selectedModel?.trim() || null
      } else if (patch.activeHarnessId) {
        // When switching harness without specifying a custom model, pick up the harness's detected model.
        const target = detected.harnesses.find((h) => h.id === patch.activeHarnessId)
        selection.selectedModel = target?.detectedModel ?? null
      }
      persist()
      const effectiveHarnessId = selection.activeHarnessId ?? detected.autoDetectedHarnessId
      const matched = detected.harnesses.find((h) => h.id === effectiveHarnessId)
      return {
        ...detected,
        activeHarnessId: effectiveHarnessId,
        selectedModel: selection.selectedModel ?? matched?.detectedModel ?? detected.autoDetectedModel
      }
    },

    connectMcp(harnessId, bearerToken) {
      return connectHarnessMcp(harnessId, {
        apiBaseUrl: options.detectOptions?.apiBaseUrl,
        workspaceDir: options.detectOptions?.workspaceDir,
        homeDir: options.detectOptions?.homeDir,
        bearerToken
      })
    }
  }
}
