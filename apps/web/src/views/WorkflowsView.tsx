// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ReactFlow,
  Background,
  Controls,
  Handle,
  Position,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps
} from '@xyflow/react'
import {
  formatErrorSentence,
  type ApiClient,
  type WorkflowGraphNodeDto,
  type WorkflowRecordDto,
  type WorkflowRunDto
} from '../api/client'
import type { MemberRow, NodeEnvelope } from '../api/types'
import type { AppRoute } from '../lib/routes'

interface WorkflowsViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalKind: 'human' | 'agent' | 'system'
  workspaceNodes?: NodeEnvelope[]
  members?: MemberRow[]
  onOpenNode?: (node: NodeEnvelope) => void
  onNavigate?: (route: AppRoute) => void
  onWorkspaceChanged: () => Promise<void>
}

interface StepMeta {
  kind: WorkflowGraphNodeDto['kind']
  label: string
  category: string
  defaultDesc: string
  defaultActor: string
  color: string
}

const STEP_PALETTE: ReadonlyArray<StepMeta> = [
  {
    kind: 'trigger_sidekick',
    label: 'Sidekick Capture',
    category: 'TRIGGER',
    defaultDesc: 'Starts when a note or capture arrives from DKG Sidekick.',
    defaultActor: 'Auto Trigger',
    color: '#0284c7'
  },
  {
    kind: 'trigger_webhook',
    label: 'n8n Inbound Webhook',
    category: 'TRIGGER',
    defaultDesc: 'Starts from an external n8n flow (Slack, Telegram, Email).',
    defaultActor: 'n8n Webhook',
    color: '#0284c7'
  },
  {
    kind: 'trigger_manual',
    label: 'Goal / Manual Start',
    category: 'TRIGGER',
    defaultDesc: 'Started manually by a human or Chief Auto-Dispatcher.',
    defaultActor: 'Human / Chief',
    color: '#0284c7'
  },
  {
    kind: 'agent_triage',
    label: 'AI Agent Work',
    category: 'AI AGENT',
    defaultDesc: 'AI agent researches, analyzes, drafts content, or triages items.',
    defaultActor: 'AI Agent',
    color: '#8b5cf6'
  },
  {
    kind: 'stage_wm',
    label: 'Stage Finding (WM)',
    category: 'WORKING MEMORY',
    defaultDesc: 'Saves draft findings into private Working Memory (safe sandbox).',
    defaultActor: 'AI Agent',
    color: '#7c3aed'
  },
  {
    kind: 'create_task',
    label: 'Create Kanban Task',
    category: 'TASK BOARD',
    defaultDesc: 'Creates an actionable task on Task Board & assigns an agent.',
    defaultActor: 'Chief / Agent',
    color: '#4f46e5'
  },
  {
    kind: 'pin_whiteboard',
    label: 'Pin to Whiteboard',
    category: 'WHITEBOARD',
    defaultDesc: 'Places a visual card or sticky note onto the workspace board.',
    defaultActor: 'AI Agent',
    color: '#4f46e5'
  },
  {
    kind: 'human_gate',
    label: 'Human Curator Gate',
    category: 'APPROVAL GATE',
    defaultDesc: 'Pauses pipeline & asks a Human Curator to approve before publishing.',
    defaultActor: 'Human Curator',
    color: '#d97706'
  },
  {
    kind: 'promote_swm',
    label: 'Share to Team (SWM)',
    category: 'SHARED MEMORY',
    defaultDesc: 'Promotes approved knowledge to Shared Working Memory.',
    defaultActor: 'Curator Approved',
    color: '#16a34a'
  },
  {
    kind: 'anchor_vm',
    label: 'Anchor Verified Memory',
    category: 'DKG V10',
    defaultDesc: 'Anchors verified provenance to OriginTrail DKG V10.',
    defaultActor: 'Curator Approved',
    color: '#16a34a'
  },
  {
    kind: 'n8n_webhook',
    label: 'Notify n8n Webhook',
    category: 'EXTERNAL N8N',
    defaultDesc: 'Sends pipeline output to a self-hosted n8n workflow.',
    defaultActor: 'Webhook',
    color: '#ea580c'
  }
]

const STEP_META_BY_KIND = new Map(STEP_PALETTE.map((s) => [s.kind, s]))

const STARTER_TEMPLATES: ReadonlyArray<{
  id: string
  title: string
  description: string
  nodes: WorkflowGraphNodeDto[]
  edges: { id: string; source: string; target: string }[]
}> = [
  {
    id: 'sidekick-swm',
    title: 'Sidekick → AI Triage → Curator Gate → SWM',
    description: 'Triages Sidekick captures into Working Memory, pauses for Human approval, then shares to SWM.',
    nodes: [
      { id: 'n1', kind: 'trigger_sidekick', label: 'Sidekick Capture', x: 30, y: 110 },
      { id: 'n2', kind: 'agent_triage', label: 'AI Agent Triage', x: 290, y: 110 },
      { id: 'n3', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 550, y: 110 },
      { id: 'n4', kind: 'human_gate', label: 'Human Curator Gate', x: 810, y: 110 },
      { id: 'n5', kind: 'promote_swm', label: 'Share to Team (SWM)', x: 1070, y: 110 }
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' },
      { id: 'e3', source: 'n3', target: 'n4' },
      { id: 'e4', source: 'n4', target: 'n5' }
    ]
  },
  {
    id: 'n8n-task-board',
    title: 'n8n Webhook → Stage WM → Create Task',
    description: 'Receives events from n8n-nodes-origintrail-dkg, stages WM, and opens a Task.',
    nodes: [
      { id: 'n1', kind: 'trigger_webhook', label: 'n8n Inbound Webhook', x: 40, y: 110 },
      { id: 'n2', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 320, y: 110 },
      { id: 'n3', kind: 'create_task', label: 'Create Kanban Task', x: 600, y: 110 }
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' }
    ]
  }
]

interface RichStepNodeData extends Record<string, unknown> {
  stepNumber: number
  kind: WorkflowGraphNodeDto['kind']
  label: string
  description: string
  assigneeName: string
  runStatus?: 'completed' | 'awaiting_approval' | 'skipped'
}

function WorkflowStepCard({ data, selected }: NodeProps) {
  const d = data as RichStepNodeData
  const meta = STEP_META_BY_KIND.get(d.kind) ?? STEP_PALETTE[3]!
  const statusColor =
    d.runStatus === 'completed'
      ? '#16a34a'
      : d.runStatus === 'awaiting_approval'
        ? '#d97706'
        : d.runStatus === 'skipped'
          ? '#64748b'
          : null

  return (
    <div
      className="rounded-[10px] border-2 shadow-sm w-[232px] text-left transition-all"
      style={{
        backgroundColor: 'var(--surface-1)',
        borderColor: selected ? '#ffffff' : statusColor ?? meta.color,
        boxShadow: selected ? `0 0 0 2px ${meta.color}` : undefined
      }}
    >
      <Handle type="target" position={Position.Left} style={{ background: meta.color, width: 8, height: 8 }} />

      {/* Top Category + Status Header */}
      <div
        className="px-2.5 py-1 rounded-t-[8px] flex items-center justify-between gap-1 text-[9px] font-bold uppercase tracking-wider"
        style={{ backgroundColor: `${meta.color}22`, color: meta.color }}
      >
        <span>
          {d.stepNumber}. {meta.category}
        </span>
        {d.runStatus && (
          <span
            className="px-1.5 py-0.2 rounded-full text-[9px] text-white"
            style={{ backgroundColor: statusColor ?? meta.color }}
          >
            {d.runStatus === 'completed'
              ? '✓ Done'
              : d.runStatus === 'awaiting_approval'
                ? '⏳ Approve'
                : 'Skipped'}
          </span>
        )}
      </div>

      {/* Main Content */}
      <div className="p-2.5 space-y-1.5">
        <div className="text-xs font-semibold leading-snug" style={{ color: 'var(--text-primary)' }}>
          {d.label}
        </div>
        <div className="text-[10px] leading-snug line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
          {d.description}
        </div>
        <div
          className="pt-1 border-t flex items-center justify-between text-[10px]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-disabled)' }}
        >
          <span className="truncate">Owner: <strong style={{ color: 'var(--text-secondary)' }}>{d.assigneeName}</strong></span>
        </div>
      </div>

      <Handle type="source" position={Position.Right} style={{ background: meta.color, width: 8, height: 8 }} />
    </div>
  )
}

const NODE_TYPES = { stepCard: WorkflowStepCard }

function toFlowNodes(
  nodes: WorkflowGraphNodeDto[],
  latestRun: WorkflowRunDto | null,
  defaultAgentName: string
): Node[] {
  const statusByNode = new Map((latestRun?.steps ?? []).map((s) => [s.nodeId, s.status]))
  return nodes.map((n, idx) => {
    const meta = STEP_META_BY_KIND.get(n.kind) ?? STEP_PALETTE[3]!
    const cfg = (n.config ?? {}) as Record<string, unknown>
    const description =
      typeof cfg.description === 'string' && cfg.description.trim()
        ? cfg.description
        : meta.defaultDesc
    const assigneeName =
      typeof cfg.assigneeName === 'string' && cfg.assigneeName.trim()
        ? cfg.assigneeName
        : n.kind === 'agent_triage' || n.kind === 'stage_wm' || n.kind === 'pin_whiteboard'
          ? defaultAgentName
          : meta.defaultActor

    return {
      id: n.id,
      type: 'stepCard',
      position: { x: n.x ?? 40 + idx * 270, y: n.y ?? 110 },
      data: {
        stepNumber: idx + 1,
        kind: n.kind,
        label: n.label,
        description,
        assigneeName,
        runStatus: statusByNode.get(n.id)
      } satisfies RichStepNodeData
    }
  })
}

function toFlowEdges(edges: { id: string; source: string; target: string }[]): Edge[] {
  return edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    animated: true,
    style: { stroke: '#6366f1', strokeWidth: 2 }
  }))
}

export function WorkflowsView(props: WorkflowsViewProps) {
  const [workflows, setWorkflows] = useState<WorkflowRecordDto[]>([])
  const [activeWf, setActiveWf] = useState<WorkflowRecordDto | null>(null)
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node>([])
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([])
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [rightTab, setRightTab] = useState<'chief' | 'trace' | 'n8n'>('chief')
  const [chiefGoal, setChiefGoal] = useState('')
  const [chiefRefineInput, setChiefRefineInput] = useState('')
  const [latestRun, setLatestRun] = useState<WorkflowRunDto | null>(null)
  const [n8nExportJson, setN8nExportJson] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const members = props.members ?? []
  const agents = useMemo(() => members.filter((m) => m.kind === 'agent'), [members])
  const defaultAgentName = agents[0]?.displayName ?? 'AI Agent (unassigned)'

  const selectWorkflow = useCallback(
    (wf: WorkflowRecordDto) => {
      const run = wf.runs[0] ?? null
      setActiveWf(wf)
      setLatestRun(run)
      setRfNodes(toFlowNodes(wf.nodes, run, defaultAgentName))
      setRfEdges(toFlowEdges(wf.edges))
      setSelectedNodeId(null)
      setN8nExportJson('')
    },
    [setRfNodes, setRfEdges, defaultAgentName]
  )

  const loadWorkflows = useCallback(async () => {
    if (!props.workspaceId) return
    setError(null)
    try {
      const res = await props.api.listWorkflows(props.workspaceId)
      setWorkflows(res.items)
      if (res.items.length > 0 && !activeWf) {
        selectWorkflow(res.items[0]!)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }, [props.api, props.workspaceId, activeWf, selectWorkflow])

  useEffect(() => {
    void loadWorkflows()
  }, [loadWorkflows])

  const createFromTemplate = async (tpl: (typeof STARTER_TEMPLATES)[number]) => {
    if (!props.projectId) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.createWorkflow({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        title: tpl.title,
        description: tpl.description,
        nodes: tpl.nodes,
        edges: tpl.edges
      })
      setWorkflows((prev) => [created, ...prev])
      selectWorkflow(created)
      setNotice(`Created workflow "${created.title}".`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const addStepNode = (kind: WorkflowGraphNodeDto['kind'], label: string) => {
    const meta = STEP_META_BY_KIND.get(kind) ?? STEP_PALETTE[3]!
    const id = `n_${Date.now().toString(36).slice(-5)}`
    const x = 40 + rfNodes.length * 270
    const y = 110
    const newNode: Node = {
      id,
      type: 'stepCard',
      position: { x, y },
      data: {
        stepNumber: rfNodes.length + 1,
        kind,
        label,
        description: meta.defaultDesc,
        assigneeName: kind === 'agent_triage' || kind === 'stage_wm' ? defaultAgentName : meta.defaultActor
      } satisfies RichStepNodeData
    }
    const prevLast = rfNodes[rfNodes.length - 1]
    setRfNodes((nds) => [...nds, newNode])
    if (prevLast) {
      setRfEdges((eds) =>
        addEdge({ id: `e_${prevLast.id}_${id}`, source: prevLast.id, target: id, animated: true }, eds)
      )
    }
    setSelectedNodeId(id)
  }

  const deleteSelectedNode = useCallback(
    (nodeId?: string) => {
      const targetId = nodeId ?? selectedNodeId
      if (!targetId) return
      setRfNodes((nds) =>
        nds
          .filter((n) => n.id !== targetId)
          .map((n, idx) => ({ ...n, data: { ...n.data, stepNumber: idx + 1 } }))
      )
      setRfEdges((eds) => eds.filter((e) => e.source !== targetId && e.target !== targetId))
      setSelectedNodeId(null)
    },
    [selectedNodeId, setRfNodes, setRfEdges]
  )

  const updateSelectedNodeData = (patch: Partial<RichStepNodeData>) => {
    if (!selectedNodeId) return
    setRfNodes((nds) =>
      nds.map((n) => (n.id === selectedNodeId ? { ...n, data: { ...n.data, ...patch } } : n))
    )
  }

  const onConnect = useCallback(
    (connection: Connection) => {
      setRfEdges((eds) => addEdge({ ...connection, animated: true, style: { stroke: '#6366f1', strokeWidth: 2 } }, eds))
    },
    [setRfEdges]
  )

  const saveCurrentWorkflow = async (): Promise<WorkflowRecordDto | null> => {
    if (!activeWf) return null
    setBusy(true)
    setError(null)
    try {
      const nodesDto: WorkflowGraphNodeDto[] = rfNodes.map((n) => {
        const d = n.data as RichStepNodeData
        return {
          id: n.id,
          kind: d.kind ?? 'agent_triage',
          label: String(d.label ?? n.id),
          x: Math.round(n.position.x),
          y: Math.round(n.position.y),
          config: {
            description: d.description,
            assigneeName: d.assigneeName
          }
        }
      })
      const edgesDto = rfEdges.map((e) => ({ id: e.id, source: e.source, target: e.target }))
      const updated = await props.api.updateWorkflow(activeWf.id, {
        nodes: nodesDto,
        edges: edgesDto
      })
      setActiveWf(updated)
      setWorkflows((prev) => prev.map((w) => (w.id === updated.id ? updated : w)))
      return updated
    } catch (err) {
      setError(formatErrorSentence(err))
      return null
    } finally {
      setBusy(false)
    }
  }

  const runCurrentWorkflow = async (forceApproved?: boolean) => {
    if (!activeWf) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await saveCurrentWorkflow()
      const wfToUse = saved ?? activeWf
      const approved = props.principalKind === 'human' && forceApproved === true
      const res = await props.api.runWorkflow(wfToUse.id, {
        input: wfToUse.title,
        humanApproved: approved
      })
      setLatestRun(res.run)
      setRfNodes(toFlowNodes(wfToUse.nodes, res.run, defaultAgentName))
      setRightTab('trace')
      setNotice(
        res.run.status === 'awaiting_approval'
          ? 'Pipeline paused at Human Curator Gate. Click "✓ Approve Gate & Continue to SWM" on the right to finish.'
          : `Pipeline completed (${res.run.steps.length} steps).`
      )
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleChiefDispatch = async () => {
    if (!chiefGoal.trim() || !props.projectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.chiefDispatch({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        goal: chiefGoal.trim()
      })
      setWorkflows((prev) => [res.workflow, ...prev])
      selectWorkflow(res.workflow)
      setRightTab('chief')
      setChiefGoal('')
      setNotice(
        `Chief created "${res.workflow.title}" with 6 visual steps, Research & Plan, and ${res.tasks.length} Tasks! Click any card to edit/assign an agent, or tell Chief on the right to adjust it.`
      )
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleChiefRefine = async () => {
    if (!activeWf || !chiefRefineInput.trim()) return
    const text = chiefRefineInput.trim()
    setBusy(true)
    setError(null)
    setNotice(null)
    setChiefRefineInput('')
    try {
      const res = await props.api.chiefRefineWorkflow(activeWf.id, text)
      setActiveWf(res.workflow)
      setWorkflows((prev) => prev.map((w) => (w.id === res.workflow.id ? res.workflow : w)))
      setRfNodes(toFlowNodes(res.workflow.nodes, latestRun, defaultAgentName))
      setRfEdges(toFlowEdges(res.workflow.edges))
      setRightTab('chief')
      setNotice(`Chief updated project: ${res.actions.join(' · ')}`)
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
      setChiefRefineInput(text)
    } finally {
      setBusy(false)
    }
  }

  const handleExportN8n = async () => {
    if (!activeWf) return
    setBusy(true)
    setError(null)
    try {
      const exported = await props.api.exportWorkflowN8n(activeWf.id)
      setN8nExportJson(JSON.stringify(exported, null, 2))
      setRightTab('n8n')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const selectedNode = selectedNodeId ? rfNodes.find((n) => n.id === selectedNodeId) : null
  const selectedData = selectedNode ? (selectedNode.data as RichStepNodeData) : null

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden" data-testid="workflows-view">
      {/* Clean Single Header Bar */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-3 shrink-0"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div>
          <h1 className="text-base font-semibold">Chief &amp; Agent Workflows</h1>
          <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            1. Give Chief a goal → 2. Click any step card to edit, assign an AI agent, or delete → 3. Click <strong>Run Pipeline</strong>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeWf && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveCurrentWorkflow().then((s) => s && setNotice('Workflow saved.'))}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                Save
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runCurrentWorkflow(false)}
                className="px-3.5 py-1 rounded-[6px] text-xs font-semibold text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                ▶ Run Pipeline
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExportN8n()}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Export n8n
              </button>
            </>
          )}
        </div>
      </div>

      {/* New Project Goal Bar (Creates a brand-new Chief Mission) */}
      <div
        className="px-4 py-2 border-b flex flex-wrap items-center gap-2 shrink-0"
        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
      >
        <span className="text-[11px] font-semibold shrink-0" style={{ color: 'var(--accent)' }}>
          New Chief Mission:
        </span>
        <input
          type="text"
          value={chiefGoal}
          onChange={(e) => setChiefGoal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleChiefDispatch()
          }}
          placeholder="e.g. Create a marketing campaign for opendkg.org apps…"
          className="flex-1 min-w-[240px] rounded-[6px] border px-2.5 py-1 text-xs"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
        <button
          type="button"
          disabled={busy || !chiefGoal.trim() || !props.projectId}
          onClick={() => void handleChiefDispatch()}
          className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          + Create Mission &amp; Plan
        </button>
      </div>

      {error && (
        <div role="alert" className="px-4 py-1.5 text-xs border-b" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="px-4 py-1.5 text-xs border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}>
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline text-[11px] cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Sidebar: Saved Missions/Workflows + Add Steps */}
        <aside
          className="w-64 border-r p-3 overflow-y-auto shrink-0 space-y-4"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="space-y-1.5">
            <h2 className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
              Your Workflows ({workflows.length})
            </h2>
            {workflows.map((wf) => {
              const active = activeWf?.id === wf.id
              return (
                <button
                  key={wf.id}
                  type="button"
                  onClick={() => selectWorkflow(wf)}
                  className="w-full text-left rounded-[8px] border p-2 text-xs space-y-0.5 cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                    borderColor: active ? 'var(--accent)' : 'var(--border)'
                  }}
                >
                  <div className="font-semibold truncate">{wf.title}</div>
                  <div className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                    {wf.nodes.length} steps · {wf.runs.length} run{wf.runs.length === 1 ? '' : 's'}
                  </div>
                </button>
              )
            })}
          </div>

          {activeWf && (
            <div className="space-y-1.5">
              <h2 className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
                + Add Step to Canvas
              </h2>
              <div className="space-y-1">
                {STEP_PALETTE.map((step) => (
                  <button
                    key={step.kind}
                    type="button"
                    title={step.defaultDesc}
                    onClick={() => addStepNode(step.kind, step.label)}
                    className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer text-left hover:opacity-90"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                  >
                    <span className="truncate">+ {step.label}</span>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: step.color }} />
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <h2 className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
              Starter Templates
            </h2>
            {STARTER_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                disabled={busy}
                onClick={() => void createFromTemplate(tpl)}
                className="w-full text-left rounded-[8px] border p-2 text-[11px] space-y-0.5 cursor-pointer"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="font-semibold">{tpl.title}</div>
                <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                  {tpl.description}
                </div>
              </button>
            ))}
          </div>
        </aside>

        {/* Center Visual Canvas + Selected Step Inspector */}
        <div className="flex-1 flex flex-col min-w-0 relative" style={{ backgroundColor: 'var(--bg)' }}>
          {!activeWf ? (
            <div className="h-full flex items-center justify-center p-6">
              <div
                className="max-w-md rounded-[12px] border p-6 space-y-3 text-center"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <h2 className="text-sm font-semibold">Start your first Chief Mission or Workflow</h2>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  Type a project goal in <strong>New Chief Mission</strong> above — Chief will automatically generate a visual step-by-step workflow, a Research &amp; Plan document, and Kanban tasks assigned to your AI agents.
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* Selected Step Inspector Bar (Rename, Description, Assign Agent, Delete) */}
              {selectedData && selectedNode && (
                <div
                  className="px-3 py-2 border-b flex flex-wrap items-center gap-2 text-xs shrink-0"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <span className="text-[10px] uppercase font-bold" style={{ color: 'var(--accent)' }}>
                    Step {selectedData.stepNumber}
                  </span>
                  <input
                    type="text"
                    aria-label="Step title"
                    value={selectedData.label}
                    onChange={(e) => updateSelectedNodeData({ label: e.target.value })}
                    placeholder="Step title…"
                    className="w-44 rounded-[5px] border px-2 py-1 text-xs"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                  <input
                    type="text"
                    aria-label="Step description"
                    value={selectedData.description}
                    onChange={(e) => updateSelectedNodeData({ description: e.target.value })}
                    placeholder="What this step does…"
                    className="flex-1 min-w-[180px] rounded-[5px] border px-2 py-1 text-xs"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                  <select
                    aria-label="Assign step owner"
                    value={selectedData.assigneeName}
                    onChange={(e) => updateSelectedNodeData({ assigneeName: e.target.value })}
                    className="rounded-[5px] border px-2 py-1 text-xs"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    <option value="Human Curator">👤 Human Curator</option>
                    <option value="AI Agent (unassigned)">🤖 Any AI Agent</option>
                    {members.map((m) => (
                      <option key={m.membershipId} value={m.displayName}>
                        {m.kind === 'agent' ? '🤖 ' : '👤 '}
                        {m.displayName}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => deleteSelectedNode(selectedNode.id)}
                    className="px-2.5 py-1 rounded-[5px] border text-xs font-medium cursor-pointer"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                  >
                    Delete Step
                  </button>
                </div>
              )}

              <div className="flex-1 min-h-0">
                <ReactFlow
                  nodes={rfNodes}
                  edges={rfEdges}
                  nodeTypes={NODE_TYPES}
                  onNodesChange={onNodesChange}
                  onEdgesChange={onEdgesChange}
                  onConnect={onConnect}
                  onNodeClick={(_ev, node) => setSelectedNodeId(node.id)}
                  onPaneClick={() => setSelectedNodeId(null)}
                  deleteKeyCode={['Backspace', 'Delete']}
                  fitView
                >
                  <Background gap={20} size={1} />
                  <Controls />
                </ReactFlow>
              </div>
            </>
          )}
        </div>

        {/* Right Panel: Chief Mission Control, Run Trace & n8n Bridge */}
        <aside
          className="w-88 border-l flex flex-col shrink-0 overflow-hidden"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="p-2 border-b flex gap-1" style={{ borderColor: 'var(--border)' }}>
            {(
              [
                ['chief', 'Chief Mission'],
                ['trace', 'Run Trace'],
                ['n8n', 'n8n Bridge']
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setRightTab(id)}
                className="flex-1 py-1 rounded-[6px] text-xs font-medium cursor-pointer"
                style={{
                  backgroundColor: rightTab === id ? 'var(--accent)' : 'var(--surface-2)',
                  color: rightTab === id ? '#fff' : 'var(--text-secondary)'
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
            {rightTab === 'chief' ? (
              activeWf ? (
                (() => {
                  const allNodes = props.workspaceNodes ?? []
                  const researchNode = activeWf.researchNodeId
                    ? allNodes.find((n) => n.id === activeWf.researchNodeId)
                    : undefined
                  const linkedTasks = allNodes.filter(
                    (n) =>
                      n.type === 'task' &&
                      (activeWf.linkedTaskIds?.includes(n.id) || n.meta?.workflowId === activeWf.id)
                  )
                  const history = activeWf.chiefHistory ?? []
                  return (
                    <div className="space-y-3">
                      <div className="rounded-[8px] border p-2.5 space-y-2" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                        <div className="font-semibold">Project Deliverables</div>
                        {researchNode && (
                          <div className="flex items-center justify-between gap-2 p-1.5 rounded border" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
                            <span className="truncate font-medium">📄 {researchNode.title}</span>
                            {props.onOpenNode && (
                              <button
                                type="button"
                                onClick={() => props.onOpenNode!(researchNode)}
                                className="text-[11px] underline shrink-0 cursor-pointer"
                                style={{ color: 'var(--accent)' }}
                              >
                                Open
                              </button>
                            )}
                          </div>
                        )}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-[10px] uppercase font-semibold" style={{ color: 'var(--text-disabled)' }}>
                            <span>Linked Tasks ({linkedTasks.length})</span>
                            {props.onNavigate && (
                              <button
                                type="button"
                                onClick={() => props.onNavigate!({ view: 'board' })}
                                className="underline cursor-pointer normal-case"
                                style={{ color: 'var(--accent)' }}
                              >
                                Open Task Board →
                              </button>
                            )}
                          </div>
                          {linkedTasks.length === 0 ? (
                            <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                              No linked tasks yet.
                            </div>
                          ) : (
                            linkedTasks.map((t) => {
                              const assigneeId = typeof t.meta.assignee === 'string' ? t.meta.assignee : null
                              const assignee = assigneeId ? members.find((m) => m.principalId === assigneeId) : null
                              return (
                                <div
                                  key={t.id}
                                  className="px-2 py-1.5 rounded border space-y-0.5"
                                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                                >
                                  <div className="font-medium truncate">{t.title}</div>
                                  <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                                    <span>{assignee ? `🤖 ${assignee.displayName}` : 'Unassigned'}</span>
                                    <span>{t.status}</span>
                                  </div>
                                </div>
                              )
                            })
                          )}
                        </div>
                      </div>

                      {/* Chief Conversation */}
                      <div className="space-y-2">
                        <div className="text-[10px] uppercase font-semibold" style={{ color: 'var(--text-disabled)' }}>
                          Edit This Mission with Chief
                        </div>
                        {history.map((msg) => (
                          <div
                            key={msg.id}
                            className="rounded-[8px] border p-2 space-y-1"
                            style={{
                              backgroundColor: msg.role === 'user' ? 'rgba(99, 102, 241, 0.12)' : 'var(--surface-2)',
                              borderColor: msg.role === 'user' ? 'var(--accent)' : 'var(--border)'
                            }}
                          >
                            <div className="text-[10px] font-semibold uppercase" style={{ color: 'var(--text-disabled)' }}>
                              {msg.role === 'user' ? 'You' : 'Chief'}
                            </div>
                            <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                          </div>
                        ))}
                      </div>

                      <form
                        onSubmit={(e) => {
                          e.preventDefault()
                          void handleChiefRefine()
                        }}
                        className="space-y-1.5 pt-2 border-t"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <input
                          type="text"
                          value={chiefRefineInput}
                          onChange={(e) => setChiefRefineInput(e.target.value)}
                          placeholder="e.g. dodaj korak za X kampanju, izbaci korak…"
                          className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
                          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        />
                        <button
                          type="submit"
                          disabled={busy || !chiefRefineInput.trim()}
                          className="w-full py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                          style={{ backgroundColor: 'var(--accent)' }}
                        >
                          {busy ? 'Updating…' : 'Update This Mission'}
                        </button>
                      </form>
                    </div>
                  )
                })()
              ) : (
                <div style={{ color: 'var(--text-secondary)' }}>
                  Create a new Chief Mission above to see deliverables and edit it live here.
                </div>
              )
            ) : rightTab === 'trace' ? (
              latestRun ? (
                <div className="space-y-2.5">
                  <div className="rounded-[8px] border p-2.5 space-y-1" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between font-semibold">
                      <span>Run {latestRun.id}</span>
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] uppercase"
                        style={{ color: latestRun.status === 'completed' ? 'var(--success)' : 'var(--warning)' }}
                      >
                        {latestRun.status.replace('_', ' ')}
                      </span>
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      Triggered by {latestRun.triggeredByName} ({latestRun.triggeredByKind})
                    </div>
                  </div>

                  {latestRun.status === 'awaiting_approval' && (
                    <div
                      className="rounded-[8px] border p-2.5 space-y-2"
                      style={{ backgroundColor: 'rgba(217, 119, 6, 0.12)', borderColor: 'var(--warning)' }}
                    >
                      <div className="font-semibold" style={{ color: 'var(--warning)' }}>
                        Human Curator Approval Required
                      </div>
                      <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        Paused before publishing to SWM / Verified Memory. Approve below to complete all remaining steps.
                      </p>
                      {props.principalKind === 'human' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runCurrentWorkflow(true)}
                          className="w-full py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                          style={{ backgroundColor: 'var(--success)' }}
                        >
                          ✓ Approve Gate &amp; Continue to SWM
                        </button>
                      )}
                    </div>
                  )}

                  {latestRun.steps.map((step, idx) => (
                    <div
                      key={`${step.nodeId}-${idx}`}
                      className="rounded-[8px] border p-2 space-y-0.5"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                    >
                      <div className="flex items-center justify-between font-medium">
                        <span>{step.label}</span>
                        <span
                          className="text-[10px] uppercase font-semibold"
                          style={{
                            color:
                              step.status === 'completed'
                                ? 'var(--success)'
                                : step.status === 'awaiting_approval'
                                  ? 'var(--warning)'
                                  : 'var(--text-disabled)'
                          }}
                        >
                          {step.status.replace('_', ' ')}
                        </span>
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {step.detail}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ color: 'var(--text-secondary)' }}>
                  Click <strong>▶ Run Pipeline</strong> above to execute every step and watch the cards light up live.
                </div>
              )
            ) : (
              <div className="space-y-3">
                <div className="rounded-[8px] border p-2.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="font-semibold">OpenDKG n8n Community Node</div>
                  <div className="font-mono text-[10px] p-2 rounded border" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
                    npm install n8n-nodes-origintrail-dkg
                  </div>
                </div>
                {n8nExportJson ? (
                  <pre className="rounded-[8px] border p-2 text-[10px] font-mono overflow-auto max-h-72" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
                    {n8nExportJson}
                  </pre>
                ) : (
                  <button
                    type="button"
                    disabled={busy || !activeWf}
                    onClick={() => void handleExportN8n()}
                    className="w-full py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    Generate n8n JSON
                  </button>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
