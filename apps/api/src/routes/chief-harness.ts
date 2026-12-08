// SPDX-License-Identifier: GPL-3.0-or-later
import type { AiRuntime } from '../ai-runtime.js'
import type { AiHarnessController } from '../ai-harnesses.js'
import type { SidekickBridgeState } from './sidekick.js'
import type { WorkflowGraphNode, WorkflowNodeKind } from './workflows.js'

export interface ChiefStepOperation {
  op: 'add_step' | 'remove_step' | 'update_step' | 'add_task'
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
  'n8n_webhook'
])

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

function sanitizeOperations(raw: unknown): ChiefStepOperation[] {
  if (!Array.isArray(raw)) return []
  const out: ChiefStepOperation[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const op = rec.op
    if (op !== 'add_step' && op !== 'remove_step' && op !== 'update_step' && op !== 'add_task') continue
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
    out.push(clean)
  }
  return out
}

function buildSmartLocalPlan(input: {
  instruction: string
  nodes: WorkflowGraphNode[]
  agentNames: string[]
  harnessLabel: string
}): ChiefHarnessResult {
  const { instruction, nodes, agentNames, harnessLabel } = input
  const lower = instruction.toLowerCase()
  const operations: ChiefStepOperation[] = []

  const stepNumMatch = instruction.match(/\b(?:step|korak|kartic[au]|#)\s*(\d+)\b/i)
  const stepNum = stepNumMatch ? Number(stepNumMatch[1]) : undefined

  const handleMatch = instruction.match(/(@[a-zA-Z0-9_.-]{2,40}|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)
  const extractedHandle = handleMatch?.[1]

  const detectedChannel =
    /\b(x\.com|twitter|tweet|tvit)\b/i.test(lower)
      ? 'x.com'
      : /\b(email|mail|mejl|gmail|smtp)\b/i.test(lower)
        ? 'email'
        : /\b(sidekick|podsetnik|reminder)\b/i.test(lower)
          ? 'sidekick'
          : /\b(github|pr|repo|commit)\b/i.test(lower)
            ? 'github'
            : /\b(slack|telegram|discord)\b/i.test(lower)
              ? 'slack'
              : undefined

  const detectedSchedule =
    /\b(svaki dan|daily|svako jutro|every day|9h|09:00)\b/i.test(lower)
      ? 'daily 09:00'
      : /\b(nedeljno|weekly|ponedeljak|monday)\b/i.test(lower)
        ? 'weekly Mon 09:00'
        : /\b(satno|hourly|svaki sat)\b/i.test(lower)
          ? 'hourly'
          : undefined

  const matchedAgent = agentNames.find((name) => lower.includes(name.toLowerCase()))

  const wantsRemove = /\b(remove|delete|drop|izbaci|obrisi|obriši|skloni|ukloni)\b/i.test(lower)
  const wantsUpdate =
    /\b(rename|preimenuj|promeni|izmeni|update|change|dodeli|assign|set|postavi|stavi nalog|nalog)\b/i.test(lower) ||
    (stepNum !== undefined && !wantsRemove && (Boolean(extractedHandle) || Boolean(detectedChannel) || Boolean(matchedAgent) || Boolean(detectedSchedule)))

  if (wantsRemove && nodes.length > 0) {
    if (stepNum !== undefined && stepNum >= 1 && stepNum <= nodes.length) {
      operations.push({ op: 'remove_step', targetStep: stepNum })
    } else {
      const stopWords = new Set(['remove', 'delete', 'drop', 'izbaci', 'obrisi', 'obriši', 'skloni', 'ukloni', 'korak', 'step', 'karticu', 'kartica', 'task', 'zadatak'])
      const words = lower.split(/\s+/).filter((w) => w.length > 2 && !stopWords.has(w))
      const matched = nodes.find((n) => words.some((w) => n.label.toLowerCase().includes(w)))
      operations.push({ op: 'remove_step', targetStep: matched ? matched.id : nodes.length })
    }
    return {
      reply: `Done — removed the requested step from the pipeline. (Tip: click ↶ Undo in the toolbar anytime to revert.)`,
      operations,
      engineLabel: harnessLabel,
      harnessId: null,
      model: null
    }
  }

  if (wantsUpdate && nodes.length > 0) {
    const target =
      stepNum !== undefined && stepNum >= 1 && stepNum <= nodes.length
        ? stepNum
        : nodes.find((n) =>
            detectedChannel && String(n.config?.channel ?? '').toLowerCase() === detectedChannel
          )?.id ?? nodes.length
    const quoteMatch = instruction.match(/["“]([^"”]{2,60})["”]/)
    const afterU = instruction.match(/\b(?:u|to|na)\s+([A-Za-z0-9@._\-\s]{3,45})$/i)
    const newLabel =
      quoteMatch?.[1]?.trim() ??
      (/\b(rename|preimenuj)\b/i.test(lower) && afterU?.[1] ? afterU[1].trim() : undefined)

    operations.push({
      op: 'update_step',
      targetStep: target,
      ...(newLabel ? { label: newLabel } : {}),
      ...(detectedChannel ? { channel: detectedChannel } : {}),
      ...(extractedHandle ? { targetAccount: extractedHandle } : {}),
      ...(detectedSchedule ? { schedule: detectedSchedule } : {}),
      ...(matchedAgent ? { assigneeName: matchedAgent } : {})
    })
    return {
      reply: `Updated the step configuration${extractedHandle ? ` (${extractedHandle})` : ''}${detectedSchedule ? ` · ${detectedSchedule}` : ''}${matchedAgent ? ` · assigned to ${matchedAgent}` : ''}.`,
      operations,
      engineLabel: harnessLabel,
      harnessId: null,
      model: null
    }
  }

  // Default: add a tailored workflow step + linked Kanban task
  const kind: WorkflowNodeKind =
    detectedChannel === 'x.com' || detectedChannel === 'email' || detectedChannel === 'slack' || /\b(n8n|webhook)\b/i.test(lower)
      ? 'n8n_webhook'
      : /\b(whiteboard|tabla)\b/i.test(lower)
        ? 'pin_whiteboard'
        : /\b(gate|odobrenje|approval|review|pregled)\b/i.test(lower)
          ? 'human_gate'
          : /\b(swm|publish|objavi u bazu)\b/i.test(lower)
            ? 'promote_swm'
            : /\b(task|zadatak|kanban)\b/i.test(lower)
              ? 'create_task'
              : 'agent_triage'

  const label = instruction.replace(/^(dodaj|add|napravi|create)\s+(korak|step|karticu)?\s*(za|for)?\s*/i, '').trim().slice(0, 44) || instruction.slice(0, 44)
  operations.push({
    op: 'add_step',
    kind,
    label,
    description: instruction.slice(0, 180),
    assigneeName: matchedAgent ?? agentNames[0] ?? 'AI Agent',
    channel: detectedChannel ?? 'internal',
    targetAccount: extractedHandle ?? '',
    schedule: detectedSchedule ?? 'manual'
  })
  operations.push({
    op: 'add_task',
    taskTitle: `[Chief] ${label}`,
    assigneeName: matchedAgent ?? agentNames[0]
  })

  return {
    reply: `Added step "${label}"${detectedChannel ? ` on ${detectedChannel}` : ''}${extractedHandle ? ` (${extractedHandle})` : ''}${matchedAgent ? ` assigned to ${matchedAgent}` : ''} and created a matching Kanban task.`,
    operations,
    engineLabel: harnessLabel,
    harnessId: null,
    model: null
  }
}

export async function invokeChiefHarness(input: {
  instruction: string
  workflowTitle: string
  nodes: WorkflowGraphNode[]
  agentNames: string[]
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
    ? `local-harness:${activeHarnessId}${activeModel ? ` (${activeModel})` : ''}`
    : 'local-chief-planner'

  const systemPrompt = [
    'You are Chief, the workflow architect inside OpenDKG Workspace.',
    'The user wants to modify or discuss their visual agent workflow.',
    'Respond ONLY with a valid JSON object matching:',
    '{"reply":"short helpful answer in the user language","operations":[{"op":"add_step"|"remove_step"|"update_step"|"add_task","targetStep":1,"kind":"agent_triage"|"human_gate"|"n8n_webhook"|"create_task"|"pin_whiteboard"|"stage_wm"|"promote_swm","label":"...","description":"...","assigneeName":"...","channel":"x.com"|"email"|"sidekick"|"github"|"slack"|"internal","targetAccount":"@handle or email","schedule":"manual"|"daily 09:00"|"weekly Mon 09:00","taskTitle":"..."}]}',
    'If the user is only asking a question or giving feedback without requesting edits, return "operations": [].'
  ].join('\n')

  const workflowSummary = input.nodes
    .map(
      (n, idx) =>
        `${idx + 1}. [${n.kind}] "${n.label}" (owner=${String(n.config?.assigneeName ?? 'AI Agent')}, channel=${String(n.config?.channel ?? 'internal')}, account=${String(n.config?.targetAccount ?? '')})`
    )
    .join('\n')

  const userPrompt = [
    `Workflow: ${input.workflowTitle}`,
    `Available AI Agents: ${input.agentNames.length > 0 ? input.agentNames.join(', ') : 'none yet'}`,
    `Current Steps:\n${workflowSummary || '(empty)'}`,
    `User Message: ${input.instruction}`
  ].join('\n\n')

  // 1. Try configured Workspace AI Runtime (Ollama / BYOK) first if allowed by egress policy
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
          maxTokens: 700,
          temperature: 0.2,
          jsonMode: true
        })
        const parsed = extractJsonObject(out.text)
        if (parsed && typeof parsed.reply === 'string') {
          return {
            reply: parsed.reply.trim(),
            operations: sanitizeOperations(parsed.operations),
            engineLabel: `${resolved.disclosure.provider ?? 'llm'}${resolved.disclosure.model ? ` (${resolved.disclosure.model})` : ''}`,
            harnessId: activeHarnessId,
            model: resolved.disclosure.model ?? activeModel
          }
        }
      }
    } catch {
      // Fall through to local Ollama / Sidekick / local planner
    }
  }

  // 2. Try local Ollama daemon directly if detected/running in harnessController
  const ollamaHarness = harnessState?.harnesses.find((h) => h.id === 'ollama' && h.running)
  const ollamaModel = ollamaHarness?.detectedModel ?? ollamaHarness?.availableModels[0]
  if (ollamaHarness && ollamaModel) {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 9000)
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
          const parsed = extractJsonObject(data.message?.content ?? '')
          if (parsed && typeof parsed.reply === 'string') {
            return {
              reply: parsed.reply.trim(),
              operations: sanitizeOperations(parsed.operations),
              engineLabel: `ollama (${ollamaModel})`,
              harnessId: 'ollama',
              model: ollamaModel
            }
          }
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // Fall through cleanly
    }
  }

  // 3. Always-available local smart planner (instant, zero latency, bilingual EN/SR)
  const local = buildSmartLocalPlan({
    instruction: input.instruction,
    nodes: input.nodes,
    agentNames: input.agentNames,
    harnessLabel: fallbackLabel
  })
  return {
    ...local,
    harnessId: activeHarnessId,
    model: activeModel
  }
}
