// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AiRuntime } from '../ai-runtime.js'
import type { AiHarnessController } from '../ai-harnesses.js'
import type { SidekickBridgeState } from './sidekick.js'
import type { ChiefMessageRecord, WorkflowGraphNode, WorkflowNodeKind } from './workflows.js'

export interface ChiefStepSpec {
  kind: WorkflowNodeKind
  label: string
  description?: string
  assigneeName?: string
  channel?: string
  targetAccount?: string
  schedule?: string
}

export interface ChiefStepOperation {
  op: 'add_step' | 'remove_step' | 'update_step' | 'replace_workflow' | 'add_task' | 'run_workflow'
  /** 1-based step index or step id or keyword to match for remove/update */
  targetStep?: number | string
  kind?: WorkflowNodeKind
  label?: string
  description?: string
  assigneeName?: string
  channel?: string
  targetAccount?: string
  schedule?: string
  taskTitle?: string
  /** For replace_workflow: complete new ordered list of steps */
  steps?: ChiefStepSpec[]
}

export interface ChiefHarnessResult {
  reply: string
  operations: ChiefStepOperation[]
  engineLabel: string
  harnessId: string | null
  model: string | null
}

const VALID_KINDS = new Set<WorkflowNodeKind>([
  'trigger_sidekick',
  'trigger_webhook',
  'trigger_manual',
  'agent_triage',
  'stage_wm',
  'human_gate',
  'promote_swm',
  'anchor_vm',
  'create_task',
  'pin_whiteboard',
  'n8n_webhook',
  'dispatch_community_mission'
])

function resolveOpenCodeBinary(): string | null {
  const candidates: string[] = []
  if (process.env.OPENCODE_CLI_BIN?.trim()) candidates.push(process.env.OPENCODE_CLI_BIN.trim())
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    candidates.push(
      path.join(localApp, 'Programs', '@opencode-aidesktop', 'resources', 'opencode-cli.exe'),
      path.join(localApp, 'Programs', '@openchamberelectron', 'resources', 'opencode-cli', 'opencode-cli.exe'),
      path.join(os.homedir(), '.opencode', 'bin', 'opencode.exe'),
      path.join(os.homedir(), '.bun', 'bin', 'opencode.exe')
    )
  } else {
    candidates.push(
      path.join(os.homedir(), '.opencode', 'bin', 'opencode'),
      path.join(os.homedir(), '.local', 'bin', 'opencode'),
      '/usr/local/bin/opencode',
      '/opt/homebrew/bin/opencode'
    )
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c
  }
  return null
}

function runOpenCodeCli(
  binaryPath: string,
  model: string | null,
  prompt: string,
  timeoutMs = 55_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const args = ['run', '--archived']
    if (model && model.trim()) {
      args.push('--model', model.trim())
    }
    args.push(prompt)

    const child = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          child.kill()
        } catch {
          // ignore
        }
        resolve({ ok: false, stdout, stderr: `${stderr}\n[timeout after ${timeoutMs}ms]` })
      }
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ ok: false, stdout, stderr: err.message })
      }
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve({ ok: code === 0 && stdout.trim().length > 0, stdout: stdout.trim(), stderr: stderr.trim() })
      }
    })
  })
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first < 0 || last <= first) return null
  try {
    const parsed = JSON.parse(candidate.slice(first, last + 1)) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore malformed json
  }
  return null
}

function sanitizeStepSpec(raw: unknown): ChiefStepSpec | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 64) : ''
  if (!label) return null
  const kind: WorkflowNodeKind =
    typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as WorkflowNodeKind)
      ? (rec.kind as WorkflowNodeKind)
      : 'agent_triage'
  const spec: ChiefStepSpec = { kind, label }
  if (typeof rec.description === 'string' && rec.description.trim()) spec.description = rec.description.trim().slice(0, 220)
  if (typeof rec.assigneeName === 'string' && rec.assigneeName.trim()) spec.assigneeName = rec.assigneeName.trim().slice(0, 64)
  if (typeof rec.channel === 'string' && rec.channel.trim()) spec.channel = rec.channel.trim().slice(0, 32)
  if (typeof rec.targetAccount === 'string') spec.targetAccount = rec.targetAccount.trim().slice(0, 96)
  if (typeof rec.schedule === 'string' && rec.schedule.trim()) spec.schedule = rec.schedule.trim().slice(0, 32)
  return spec
}

function sanitizeOperations(raw: unknown): ChiefStepOperation[] {
  if (!Array.isArray(raw)) return []
  const out: ChiefStepOperation[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const op = rec.op
    if (
      op !== 'add_step' &&
      op !== 'remove_step' &&
      op !== 'update_step' &&
      op !== 'replace_workflow' &&
      op !== 'add_task' &&
      op !== 'run_workflow'
    ) {
      continue
    }
    const clean: ChiefStepOperation = { op }
    if (typeof rec.targetStep === 'number' || typeof rec.targetStep === 'string') clean.targetStep = rec.targetStep
    if (typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as WorkflowNodeKind)) {
      clean.kind = rec.kind as WorkflowNodeKind
    }
    if (typeof rec.label === 'string' && rec.label.trim()) clean.label = rec.label.trim().slice(0, 64)
    if (typeof rec.description === 'string' && rec.description.trim()) clean.description = rec.description.trim().slice(0, 220)
    if (typeof rec.assigneeName === 'string' && rec.assigneeName.trim()) clean.assigneeName = rec.assigneeName.trim().slice(0, 64)
    if (typeof rec.channel === 'string' && rec.channel.trim()) clean.channel = rec.channel.trim().slice(0, 32)
    if (typeof rec.targetAccount === 'string') clean.targetAccount = rec.targetAccount.trim().slice(0, 96)
    if (typeof rec.schedule === 'string' && rec.schedule.trim()) clean.schedule = rec.schedule.trim().slice(0, 32)
    if (typeof rec.taskTitle === 'string' && rec.taskTitle.trim()) clean.taskTitle = rec.taskTitle.trim().slice(0, 120)
    if (op === 'replace_workflow' && Array.isArray(rec.steps)) {
      const steps = rec.steps.map(sanitizeStepSpec).filter((s): s is ChiefStepSpec => s !== null).slice(0, 10)
      if (steps.length > 0) clean.steps = steps
      else continue
    }
    out.push(clean)
  }
  return out
}

function looksSerbian(text: string): boolean {
  return /\b(zdravo|cao|ćao|pozdrav|ej|dodaj|obrisi|obriši|izbaci|skloni|promeni|izmeni|preimenuj|dodeli|korak|plan|sta|šta|kako|misliš|mislis|predloži|predlozi|može|moze|treba|nalog|svaki|dan|hvala|hajde|uradimo|napravi)\b/i.test(
    text
  )
}

function buildConversationalFallback(input: {
  instruction: string
  workflowTitle: string
  nodes: WorkflowGraphNode[]
  harnessLabel: string
}): ChiefHarnessResult {
  const sr = looksSerbian(input.instruction)
  const stepList = input.nodes.map((n, i) => `${i + 1}. ${n.label}`).join('\n')
  return {
    reply: sr
      ? `Trenutno gledam "${input.workflowTitle}" (${input.nodes.length} koraka):\n${stepList || '(prazno)'}\n\nLokalni AI model (${input.harnessLabel}) nije odgovorio na vreme — proveri da li je izabrani harness/model aktivan u dropdownu iznad pa pokušaj ponovo.`
      : `Looking at "${input.workflowTitle}" (${input.nodes.length} steps):\n${stepList || '(empty)'}\n\nThe local AI model (${input.harnessLabel}) did not respond in time — check the selected harness/model in the dropdown above and try again.`,
    operations: [],
    engineLabel: `${input.harnessLabel} (offline fallback)`,
    harnessId: null,
    model: null
  }
}

export async function runChiefTextPrompt(input: {
  prompt: string
  harnessController?: AiHarnessController | null
  timeoutMs?: number
}): Promise<{ ok: boolean; text: string; model: string | null }> {
  const bin = resolveOpenCodeBinary()
  if (!bin) return { ok: false, text: '', model: null }
  const harnessState = input.harnessController ? await input.harnessController.getState().catch(() => null) : null
  const activeModel = harnessState?.selectedModel ?? null
  const modelToUse = activeModel && activeModel.includes('/') ? activeModel : 'opencode-go/deepseek-v4.1-flash'
  const res = await runOpenCodeCli(bin, modelToUse, input.prompt, input.timeoutMs ?? 50_000)
  return { ok: res.ok, text: res.stdout.trim(), model: modelToUse }
}

export async function invokeChiefHarness(input: {
  instruction: string
  workflowTitle: string
  nodes: WorkflowGraphNode[]
  agentNames: string[]
  chatHistory?: ChiefMessageRecord[]
  latestRunSummary?: string
  workspaceId: string
  moduleId: string | null
  principal: { id: string; kind: 'human' | 'agent' | 'system' }
  aiRuntime?: AiRuntime | null
  harnessController?: AiHarnessController | null
  sidekickBridgeState?: SidekickBridgeState | null
  fetchImpl?: typeof fetch
}): Promise<ChiefHarnessResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const harnessState = input.harnessController ? await input.harnessController.getState().catch(() => null) : null
  const activeHarnessId = harnessState?.activeHarnessId ?? null
  const activeModel = harnessState?.selectedModel ?? null
  const fallbackLabel = activeHarnessId
    ? `${activeHarnessId}${activeModel ? ` · ${activeModel}` : ''}`
    : 'local-chief'

  const systemPrompt = [
    'You are Chief, an intelligent conversational workflow architect inside OpenDKG Workspace.',
    'You can see the user\'s entire current visual workflow and recent conversation.',
    'Always reply naturally in the SAME language the user writes in (e.g. Serbian if they write in Serbian, English if in English).',
    'DECISION RULES:',
    '1. If the user is greeting you ("hi", "zdravo"), asking questions, or brainstorming WITHOUT asking to change the canvas, reply conversationally and return "operations": [].',
    '2. If the user asks to design or replace the workflow with a new workflow (e.g. "napravi mali workflow koji ce da scrapuje X za origintrail i novosti"), return a single "replace_workflow" operation with 3-5 clean, well-structured steps (proper short titles, clear descriptions, channel like "x.com"/"email"/"sidekick"/"github"/"internal", targetAccount like "@origin_trail", schedule like "daily 09:00", and a human_gate if publishing externally).',
    '3. If the user asks to add, remove, or edit specific step(s), use "add_step", "remove_step", or "update_step" (set "targetStep" to a 1-based step number like 2, or "all" to update every step at once). ALWAYS provide a clean, descriptive "label" for add_step — NEVER omit "label" or use words like "moze"/"ok".',
    '4. If the user asks you to RUN or TEST the workflow right now (e.g. "uradi test", "pokreni", "probaj"), include {"op":"run_workflow"} in "operations" so the server ACTUALLY executes it and saves real results! NEVER fabricate or hallucinate fake test tables, mock 200 OK responses, or fake drafts.',
    '5. NEVER copy raw user sentences as a step label. Always craft clean, concise step titles (2-6 words).',
    '6. Respond ONLY with a single valid JSON object (no markdown outside JSON):',
    '{"reply":"your natural reply explaining your thoughts or what you built","operations":[{"op":"replace_workflow","steps":[{"kind":"trigger_manual"|"agent_triage"|"n8n_webhook"|"human_gate"|"promote_swm"|"create_task"|"pin_whiteboard"|"stage_wm","label":"Short Step Title","description":"Clear explanation of what happens","assigneeName":"AI Agent or Human Curator","channel":"x.com"|"email"|"sidekick"|"github"|"slack"|"internal","targetAccount":"@handle or email or empty","schedule":"manual"|"daily 09:00"|"weekly Mon 09:00"}]}]}'
  ].join('\n')

  const workflowSummary = input.nodes
    .map(
      (n, idx) =>
        `${idx + 1}. [${n.kind}] "${n.label}" (desc=${String(n.config?.description ?? '')}, owner=${String(n.config?.assigneeName ?? 'AI Agent')}, channel=${String(n.config?.channel ?? 'internal')}, account=${String(n.config?.targetAccount ?? '')}, schedule=${String(n.config?.schedule ?? 'manual')})`
    )
    .join('\n')

  const recentChat = (input.chatHistory ?? [])
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'User' : 'Chief'}: ${m.text.slice(0, 260)}`)
    .join('\n')

  const userPrompt = [
    `Current Workflow Title: ${input.workflowTitle}`,
    `Available AI Agents in Workspace: ${input.agentNames.length > 0 ? input.agentNames.join(', ') : 'none yet (use "AI Agent" or "Human Curator")'}`,
    `Current Steps on Canvas:\n${workflowSummary || '(empty)'}`,
    input.latestRunSummary ? `Latest Workflow Run Results:\n${input.latestRunSummary.slice(0, 2200)}` : '',
    recentChat ? `Recent Chat:\n${recentChat}` : '',
    `Latest User Message: ${input.instruction}`
  ]
    .filter(Boolean)
    .join('\n\n')

  const parseLlmReply = (rawText: string, engineLabel: string, hId: string | null, mod: string | null): ChiefHarnessResult | null => {
    const parsed = extractJsonObject(rawText)
    if (parsed && typeof parsed.reply === 'string') {
      return {
        reply: parsed.reply.trim(),
        operations: sanitizeOperations(parsed.operations),
        engineLabel,
        harnessId: hId,
        model: mod
      }
    }
    // Even if the model replied with plain conversational text instead of JSON, return it cleanly without mutating canvas!
    const plain = rawText.trim()
    if (plain.length > 0) {
      return {
        reply: plain,
        operations: [],
        engineLabel,
        harnessId: hId,
        model: mod
      }
    }
    return null
  }

  // 1. LIVE OPENCODE / OPENCHAMBER CLI HARNESS (uses user's real configured model, e.g. opencode-go/deepseek-v4.1-flash!)
  if (activeHarnessId === 'opencode' || activeHarnessId === 'openchamber' || !activeHarnessId) {
    const bin = resolveOpenCodeBinary()
    if (bin) {
      const modelToUse =
        activeModel && activeModel.includes('/')
          ? activeModel
          : 'opencode-go/deepseek-v4.1-flash'
      const combined = `${systemPrompt}\n\n---\n\n${userPrompt}\n\nRemember: output ONLY valid JSON.`
      const res = await runOpenCodeCli(bin, modelToUse, combined, 75_000)
      if (res.ok) {
        const parsed = parseLlmReply(res.stdout, `opencode · ${modelToUse}`, 'opencode', modelToUse)
        if (parsed) return parsed
      }
    }
  }

  // 2. Configured Workspace AI Runtime (Ollama / BYOK) if allowed by egress policy
  if (input.aiRuntime) {
    try {
      const resolved = await input.aiRuntime.resolve({
        workspaceId: input.workspaceId,
        moduleId: input.moduleId,
        principal: input.principal
      })
      if (resolved.llm) {
        const out = await resolved.llm.complete({
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
          maxTokens: 900,
          temperature: 0.3,
          jsonMode: true
        })
        const parsed = parseLlmReply(
          out.text,
          `${resolved.disclosure.provider ?? 'llm'}${resolved.disclosure.model ? ` · ${resolved.disclosure.model}` : ''}`,
          activeHarnessId,
          resolved.disclosure.model ?? activeModel
        )
        if (parsed) return parsed
      }
    } catch {
      // Fall through to local Ollama
    }
  }

  // 3. Local Ollama daemon if running
  const ollamaHarness = harnessState?.harnesses.find((h) => h.id === 'ollama' && h.running)
  const ollamaModel = ollamaHarness?.detectedModel ?? ollamaHarness?.availableModels[0]
  if (ollamaHarness && ollamaModel) {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 20_000)
      try {
        const res = await fetchImpl('http://127.0.0.1:11434/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: ollamaModel,
            stream: false,
            format: 'json',
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ]
          }),
          signal: ac.signal
        })
        if (res.ok) {
          const data = (await res.json()) as { message?: { content?: string } }
          const parsed = parseLlmReply(data.message?.content ?? '', `ollama · ${ollamaModel}`, 'ollama', ollamaModel)
          if (parsed) return parsed
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // Fall through cleanly
    }
  }

  // 4. Honest fallback — NEVER blindly corrupts the workflow with raw user sentences!
  return buildConversationalFallback({
    instruction: input.instruction,
    workflowTitle: input.workflowTitle,
    nodes: input.nodes,
    harnessLabel: fallbackLabel
  })
}
