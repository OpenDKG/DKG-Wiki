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

function looksSerbian(text: string): boolean {
  return /\b(zdravo|cao|ćao|pozdrav|ej|dodaj|obrisi|obriši|izbaci|skloni|promeni|izmeni|preimenuj|dodeli|korak|plan|sta|šta|kako|misliš|mislis|predloži|predlozi|može|moze|treba|nalog|svaki|dan|hvala)\b/i.test(
    text
  )
}

function buildConversationalReview(input: {
  instruction: string
  workflowTitle: string
  nodes: WorkflowGraphNode[]
  agentNames: string[]
  harnessLabel: string
}): ChiefHarnessResult {
  const { instruction, workflowTitle, nodes, agentNames, harnessLabel } = input
  const sr = looksSerbian(instruction)
  const stepList = nodes
    .map((n, i) => {
      const acct = typeof n.config?.targetAccount === 'string' && n.config.targetAccount ? ` (${n.config.targetAccount})` : ''
      const owner = typeof n.config?.assigneeName === 'string' && n.config.assigneeName ? ` — ${n.config.assigneeName}` : ''
      return `${i + 1}. ${n.label}${acct}${owner}`
    })
    .join('\n')

  const missingAccounts = nodes
    .map((n, i) => ({ idx: i + 1, n }))
    .filter(({ n }) => n.kind === 'n8n_webhook' && !(typeof n.config?.targetAccount === 'string' && n.config.targetAccount.trim()))
  const hasHumanGate = nodes.some((n) => n.kind === 'human_gate')

  const suggestions: string[] = []
  if (missingAccounts.length > 0) {
    suggestions.push(
      sr
        ? `Korak #${missingAccounts[0]!.idx} ("${missingAccounts[0]!.n.label}") još nema upisan nalog/@handle — možeš reći npr. "postavi nalog na korak ${missingAccounts[0]!.idx} @opendkg".`
        : `Step #${missingAccounts[0]!.idx} ("${missingAccounts[0]!.n.label}") has no target @handle/email yet — say e.g. "set account on step ${missingAccounts[0]!.idx} to @opendkg".`
    )
  }
  if (!hasHumanGate && nodes.length > 0) {
    suggestions.push(
      sr
        ? 'Nemaš Human Approval Gate pre objave — mogu da dodam korak za ljudsko odobrenje ako želiš.'
        : 'There is no Human Approval Gate before publishing — I can add one if you want.'
    )
  }
  if (agentNames.length === 0) {
    suggestions.push(
      sr
        ? 'Još nemaš dodatih AI agenata u ovom workspace-u (možeš ih dodati u Settings → Members).'
        : 'No AI agents are registered in this workspace yet (you can add them under Settings → Members).'
    )
  }

  const reply = sr
    ? [
        `Zdravo! Gledam tvoj workflow "${workflowTitle}" (${nodes.length} koraka):`,
        stepList || '(trenutno je prazan)',
        suggestions.length > 0 ? `\nPredlozi:\n• ${suggestions.join('\n• ')}` : '',
        '\nReci mi šta ti se sviđa, šta da promenimo, ili mi zadaj konkretno npr.: "dodaj korak za X.com @opendkg svaki dan u 9h" ili "obriši korak 2". Ništa neću menjati na tabli dok mi ne kažeš.'
      ]
        .filter(Boolean)
        .join('\n')
    : [
        `Hi! I'm looking at your workflow "${workflowTitle}" (${nodes.length} steps):`,
        stepList || '(currently empty)',
        suggestions.length > 0 ? `\nSuggestions:\n• ${suggestions.join('\n• ')}` : '',
        '\nTell me what you like or want to improve, or give me an edit command like "add step for X.com @opendkg daily 09:00" or "remove step 2". I will not modify the canvas until you ask.'
      ]
        .filter(Boolean)
        .join('\n')

  return {
    reply,
    operations: [],
    engineLabel: harnessLabel,
    harnessId: null,
    model: null
  }
}

function buildSmartLocalPlan(input: {
  instruction: string
  workflowTitle: string
  nodes: WorkflowGraphNode[]
  agentNames: string[]
  harnessLabel: string
}): ChiefHarnessResult {
  const { instruction, workflowTitle, nodes, agentNames, harnessLabel } = input
  const trimmed = instruction.trim()
  const lower = trimmed.toLowerCase()
  const operations: ChiefStepOperation[] = []

  // Explicit intent detection — NEVER mutate the workflow on greetings, questions, or general chat!
  const wantsAdd = /\b(add|create|insert|append|dodaj|ubaci|napravi|kreiraj|stavi nov[iu]?)\b/i.test(lower)
  const wantsRemove = /\b(remove|delete|drop|izbaci|obrisi|obriši|skloni|ukloni)\b/i.test(lower)
  const wantsUpdate = /\b(rename|preimenuj|promeni|izmeni|update|change|dodeli|assign|set|postavi|stavi nalog)\b/i.test(lower)

  const isGreetingOrQuestion =
    /^(hi|hello|hey|yo|sup|zdravo|cao|ćao|pozdrav|ej|dobar dan|dobro jutro|dobro vece|dobro veče|hvala|thanks|ok|okej|važi|vazi|super|cool)[\s!.,?]*$/i.test(
      trimmed
    ) ||
    (!wantsAdd && !wantsRemove && !wantsUpdate)

  if (isGreetingOrQuestion) {
    return buildConversationalReview({
      instruction: trimmed,
      workflowTitle,
      nodes,
      agentNames,
      harnessLabel
    })
  }

  const stepNumMatch = trimmed.match(/\b(?:step|korak|kartic[au]|#)\s*(\d+)\b/i)
  const stepNum = stepNumMatch ? Number(stepNumMatch[1]) : undefined

  const handleMatch = trimmed.match(/(@[a-zA-Z0-9_.-]{2,40}|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)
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
      reply: looksSerbian(trimmed)
        ? 'Obrisao sam traženi korak iz workflow-a. (Ako si se predomislio, klikni ↶ Undo gore.)'
        : 'Done — removed the requested step from the pipeline. (Tip: click ↶ Undo in the toolbar anytime to revert.)',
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
    const quoteMatch = trimmed.match(/["“]([^"”]{2,60})["”]/)
    const afterU = trimmed.match(/\b(?:u|to|na)\s+([A-Za-z0-9@._\-\s]{3,45})$/i)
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
      reply: looksSerbian(trimmed)
        ? `Izmenio sam korak${extractedHandle ? ` (${extractedHandle})` : ''}${detectedSchedule ? ` · ${detectedSchedule}` : ''}${matchedAgent ? ` · dodeljen ${matchedAgent}` : ''}.`
        : `Updated the step configuration${extractedHandle ? ` (${extractedHandle})` : ''}${detectedSchedule ? ` · ${detectedSchedule}` : ''}${matchedAgent ? ` · assigned to ${matchedAgent}` : ''}.`,
      operations,
      engineLabel: harnessLabel,
      harnessId: null,
      model: null
    }
  }

  // Explicit Add Step + Task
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

  const label = trimmed.replace(/^(dodaj|add|napravi|create|ubaci)\s+(korak|step|karticu)?\s*(za|for)?\s*/i, '').trim().slice(0, 44) || trimmed.slice(0, 44)
  operations.push({
    op: 'add_step',
    kind,
    label,
    description: trimmed.slice(0, 180),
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
    reply: looksSerbian(trimmed)
      ? `Dodao sam korak "${label}"${detectedChannel ? ` (${detectedChannel})` : ''}${extractedHandle ? ` · ${extractedHandle}` : ''}${matchedAgent ? ` · agent ${matchedAgent}` : ''} i kreirao povezan zadatak.`
      : `Added step "${label}"${detectedChannel ? ` on ${detectedChannel}` : ''}${extractedHandle ? ` (${extractedHandle})` : ''}${matchedAgent ? ` assigned to ${matchedAgent}` : ''} and created a matching Kanban task.`,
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
    ? `${activeHarnessId}${activeModel ? ` · ${activeModel}` : ''}`
    : 'local-chief-advisor'

  const systemPrompt = [
    'You are Chief, a friendly conversational workflow architect inside OpenDKG Workspace.',
    'You can see the user\'s entire current workflow plan.',
    'Discuss the plan naturally, answer questions, suggest improvements, and collaborate with the user in their language.',
    'CRITICAL RULE: ONLY put items in "operations" when the user EXPLICITLY asks to add, remove, rename, reorder, or modify steps/tasks.',
    'For greetings ("hi", "zdravo"), questions, opinions, or brainstorming, ALWAYS return "operations": [].',
    'Respond ONLY with a valid JSON object matching:',
    '{"reply":"natural conversational reply in the user language","operations":[{"op":"add_step"|"remove_step"|"update_step"|"add_task","targetStep":1,"kind":"agent_triage"|"human_gate"|"n8n_webhook"|"create_task"|"pin_whiteboard"|"stage_wm"|"promote_swm","label":"...","description":"...","assigneeName":"...","channel":"x.com"|"email"|"sidekick"|"github"|"slack"|"internal","targetAccount":"@handle or email","schedule":"manual"|"daily 09:00"|"weekly Mon 09:00","taskTitle":"..."}]}'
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
          temperature: 0.3,
          jsonMode: true
        })
        const parsed = extractJsonObject(out.text)
        if (parsed && typeof parsed.reply === 'string') {
          return {
            reply: parsed.reply.trim(),
            operations: sanitizeOperations(parsed.operations),
            engineLabel: `${resolved.disclosure.provider ?? 'llm'}${resolved.disclosure.model ? ` · ${resolved.disclosure.model}` : ''}`,
            harnessId: activeHarnessId,
            model: resolved.disclosure.model ?? activeModel
          }
        }
      }
    } catch {
      // Fall through to local Ollama / local advisor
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
              engineLabel: `ollama · ${ollamaModel}`,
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

  // 3. Conversational bilingual EN/SR local advisor (never mutates on greetings/questions)
  const local = buildSmartLocalPlan({
    instruction: input.instruction,
    workflowTitle: input.workflowTitle,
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
