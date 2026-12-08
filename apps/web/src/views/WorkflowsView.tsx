// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useState } from 'react'
import {
  ReactFlow,
  Background,
  Controls,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node
} from '@xyflow/react'
import {
  formatErrorSentence,
  type ApiClient,
  type WorkflowGraphNodeDto,
  type WorkflowRecordDto,
  type WorkflowRunDto
} from '../api/client'

interface WorkflowsViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalKind: 'human' | 'agent' | 'system'
  onWorkspaceChanged: () => Promise<void>
}

const STEP_PALETTE: ReadonlyArray<{
  kind: WorkflowGraphNodeDto['kind']
  label: string
  category: 'Trigger' | 'Agent & WM' | 'Governance' | 'Output & n8n'
  color: string
}> = [
  { kind: 'trigger_sidekick', label: 'Sidekick Capture', category: 'Trigger', color: '#0284c7' },
  { kind: 'trigger_webhook', label: 'n8n Inbound Webhook', category: 'Trigger', color: '#0284c7' },
  { kind: 'agent_triage', label: 'AI Agent Triage', category: 'Agent & WM', color: '#8b5cf6' },
  { kind: 'stage_wm', label: 'Stage Finding (WM)', category: 'Agent & WM', color: '#8b5cf6' },
  { kind: 'human_gate', label: 'Human Curator Gate', category: 'Governance', color: '#d97706' },
  { kind: 'promote_swm', label: 'Share to Team (SWM)', category: 'Output & n8n', color: '#16a34a' },
  { kind: 'anchor_vm', label: 'Anchor Verified Memory', category: 'Output & n8n', color: '#16a34a' },
  { kind: 'create_task', label: 'Create Task', category: 'Output & n8n', color: '#4f46e5' },
  { kind: 'pin_whiteboard', label: 'Pin to Whiteboard', category: 'Output & n8n', color: '#4f46e5' },
  { kind: 'n8n_webhook', label: 'Notify n8n Webhook', category: 'Output & n8n', color: '#ea580c' }
]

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
    description: 'Triages incoming DKG Sidekick captures into Working Memory, pauses at a Human Curator Gate in Inbox, then promotes to Shared Working Memory.',
    nodes: [
      { id: 'n1', kind: 'trigger_sidekick', label: 'Sidekick Capture', x: 40, y: 120 },
      { id: 'n2', kind: 'agent_triage', label: 'AI Agent Triage', x: 260, y: 120 },
      { id: 'n3', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 480, y: 120 },
      { id: 'n4', kind: 'human_gate', label: 'Human Curator Gate', x: 700, y: 120 },
      { id: 'n5', kind: 'promote_swm', label: 'Share to Team (SWM)', x: 920, y: 120 }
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
    description: 'Receives findings from self-hosted n8n (Slack, Telegram, Email) via n8n-nodes-origintrail-dkg, stages Working Memory, and opens a Task.',
    nodes: [
      { id: 'n1', kind: 'trigger_webhook', label: 'n8n Inbound Webhook', x: 60, y: 120 },
      { id: 'n2', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 320, y: 120 },
      { id: 'n3', kind: 'create_task', label: 'Create Task', x: 580, y: 120 }
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' }
    ]
  },
  {
    id: 'verified-memory',
    title: 'Research → Curator Gate → Verified Memory',
    description: 'Human-gated publication pipeline from Working Memory to Verified Memory (DKG V10) with full provenance trail.',
    nodes: [
      { id: 'n1', kind: 'trigger_manual', label: 'Manual Research Run', x: 60, y: 120 },
      { id: 'n2', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 290, y: 120 },
      { id: 'n3', kind: 'human_gate', label: 'Human Curator Gate', x: 520, y: 120 },
      { id: 'n4', kind: 'anchor_vm', label: 'Anchor Verified Memory', x: 750, y: 120 }
    ],
    edges: [
      { id: 'e1', source: 'n1', target: 'n2' },
      { id: 'e2', source: 'n2', target: 'n3' },
      { id: 'e3', source: 'n3', target: 'n4' }
    ]
  }
]

function colorForKind(kind: WorkflowGraphNodeDto['kind']): string {
  return STEP_PALETTE.find((s) => s.kind === kind)?.color ?? '#6366f1'
}

function toFlowNodes(nodes: WorkflowGraphNodeDto[]): Node[] {
  return nodes.map((n) => ({
    id: n.id,
    position: { x: n.x, y: n.y },
    data: { label: `${n.label}`, kind: n.kind },
    style: {
      borderRadius: 10,
      border: `2px solid ${colorForKind(n.kind)}`,
      background: 'var(--surface-1)',
      color: 'var(--text-primary)',
      fontSize: 12,
      fontWeight: 600,
      padding: '8px 12px',
      minWidth: 165
    }
  }))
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
  const [rightTab, setRightTab] = useState<'trace' | 'n8n'>('trace')
  const [runInput, setRunInput] = useState('')
  const [chiefGoal, setChiefGoal] = useState('')
  const [humanApproved, setHumanApproved] = useState(false)
  const [latestRun, setLatestRun] = useState<WorkflowRunDto | null>(null)
  const [n8nExportJson, setN8nExportJson] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const selectWorkflow = useCallback(
    (wf: WorkflowRecordDto) => {
      setActiveWf(wf)
      setRfNodes(toFlowNodes(wf.nodes))
      setRfEdges(toFlowEdges(wf.edges))
      setLatestRun(wf.runs[0] ?? null)
      setN8nExportJson('')
    },
    [setRfNodes, setRfEdges]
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
    const id = `n_${Date.now().toString(36).slice(-5)}`
    const x = 80 + rfNodes.length * 190
    const y = 120 + (rfNodes.length % 2) * 70
    const newNode: Node = {
      id,
      position: { x, y },
      data: { label, kind },
      style: {
        borderRadius: 10,
        border: `2px solid ${colorForKind(kind)}`,
        background: 'var(--surface-1)',
        color: 'var(--text-primary)',
        fontSize: 12,
        fontWeight: 600,
        padding: '8px 12px',
        minWidth: 165
      }
    }
    const prevLast = rfNodes[rfNodes.length - 1]
    setRfNodes((nds) => [...nds, newNode])
    if (prevLast) {
      setRfEdges((eds) =>
        addEdge({ id: `e_${prevLast.id}_${id}`, source: prevLast.id, target: id, animated: true }, eds)
      )
    }
  }

  const onConnect = useCallback(
    (connection: Connection) => {
      setRfEdges((eds) => addEdge({ ...connection, animated: true, style: { stroke: '#6366f1', strokeWidth: 2 } }, eds))
    },
    [setRfEdges]
  )

  const saveCurrentWorkflow = async () => {
    if (!activeWf) return
    setBusy(true)
    setError(null)
    try {
      const nodesDto: WorkflowGraphNodeDto[] = rfNodes.map((n) => ({
        id: n.id,
        kind: (n.data?.kind as WorkflowGraphNodeDto['kind']) ?? 'agent_triage',
        label: String(n.data?.label ?? n.id),
        x: Math.round(n.position.x),
        y: Math.round(n.position.y)
      }))
      const edgesDto = rfEdges.map((e) => ({ id: e.id, source: e.source, target: e.target }))
      const updated = await props.api.updateWorkflow(activeWf.id, {
        nodes: nodesDto,
        edges: edgesDto
      })
      setActiveWf(updated)
      setWorkflows((prev) => prev.map((w) => (w.id === updated.id ? updated : w)))
      setNotice('Workflow graph saved.')
    } catch (err) {
      setError(formatErrorSentence(err))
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
      await saveCurrentWorkflow()
      const approved = props.principalKind === 'human' && (forceApproved === true || humanApproved)
      const res = await props.api.runWorkflow(activeWf.id, {
        input: runInput.trim() || undefined,
        humanApproved: approved
      })
      setLatestRun(res.run)
      setRightTab('trace')
      setNotice(
        res.run.status === 'awaiting_approval'
          ? 'Workflow paused at Human Curator Gate. Click "Approve Gate & Continue" in Run Trace or approve from Inbox.'
          : `Workflow run ${res.run.id} completed (${res.run.steps.length} steps).`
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
      setChiefGoal('')
      const assigned = res.tasks.filter((t) => t.assigneeName).map((t) => t.assigneeName)
      setNotice(
        `Chief dispatched "${res.goal}": created Research (${res.researchNode.key}), visual Workflow, and ${res.tasks.length} Tasks${
          assigned.length > 0 ? ` (assigned to ${[...new Set(assigned)].join(', ')})` : ''
        }.`
      )
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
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
      const text = JSON.stringify(exported, null, 2)
      setN8nExportJson(text)
      setRightTab('n8n')
      setNotice('Generated n8n workflow JSON compatible with n8n-nodes-origintrail-dkg.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden" data-testid="workflows-view">
      {/* Header */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div>
          <h1 className="text-base font-semibold">Agent Workflows &amp; n8n Bridge</h1>
          <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            Visual Working Memory → Curator Gate → Shared Working Memory &amp; Verified Memory pipelines, plus 1-click export to <code>n8n-nodes-origintrail-dkg</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeWf && (
            <>
              <input
                type="text"
                value={runInput}
                onChange={(e) => setRunInput(e.target.value)}
                placeholder="Optional run input / finding summary…"
                className="rounded-[6px] border px-2.5 py-1 text-xs w-56"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              {props.principalKind === 'human' && (
                <label className="flex items-center gap-1.5 text-xs cursor-pointer" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={humanApproved}
                    onChange={(e) => setHumanApproved(e.target.checked)}
                  />
                  Curator Approved
                </label>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveCurrentWorkflow()}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                Save
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runCurrentWorkflow()}
                className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Run Workflow
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExportN8n()}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
              >
                Export n8n JSON
              </button>
            </>
          )}
        </div>
      </div>

      {/* Chief Auto-Dispatcher (Open-Source Local-First Supervisor) */}
      <div
        className="px-4 py-2 border-b flex flex-wrap items-center gap-2 shrink-0"
        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
      >
        <span
          className="px-2 py-0.5 rounded border text-[10px] font-semibold uppercase tracking-wider shrink-0"
          style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-1)' }}
          title="Give Chief one goal: it automatically creates Research with ranked options, builds a visual WM -> Curator Gate -> SWM workflow, creates Kanban tasks, and dispatches handoffs to available AI agents."
        >
          Chief Auto-Dispatcher
        </span>
        <input
          type="text"
          value={chiefGoal}
          onChange={(e) => setChiefGoal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleChiefDispatch()
          }}
          placeholder="Describe a project goal — Chief will create Research, Plan, Workflow, Tasks & assign AI agents…"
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
          Dispatch to Chief
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="px-4 py-1.5 text-xs border-b"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          className="px-4 py-1.5 text-xs border-b"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
        >
          {notice}
        </div>
      )}

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Sidebar: Saved Workflows + Step Palette */}
        <aside
          className="w-68 border-r p-3 overflow-y-auto shrink-0 space-y-4"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="space-y-1.5">
            <h2 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              Workspace Workflows ({workflows.length})
            </h2>
            {workflows.map((wf) => (
              <button
                key={wf.id}
                type="button"
                onClick={() => selectWorkflow(wf)}
                className="w-full text-left rounded-[8px] border p-2 text-xs space-y-0.5 cursor-pointer"
                style={{
                  backgroundColor: activeWf?.id === wf.id ? 'var(--surface-2)' : 'transparent',
                  borderColor: activeWf?.id === wf.id ? 'var(--accent)' : 'var(--border)'
                }}
              >
                <div className="font-medium truncate">{wf.title}</div>
                <div className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                  {wf.nodes.length} steps · {wf.runs.length} runs
                </div>
              </button>
            ))}
          </div>

          <div className="space-y-1.5">
            <h2 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              New from Template
            </h2>
            {STARTER_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                disabled={busy}
                onClick={() => void createFromTemplate(tpl)}
                className="w-full text-left rounded-[8px] border p-2 text-xs space-y-0.5 cursor-pointer hover:opacity-90"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="font-semibold leading-snug">+ {tpl.title}</div>
                <div className="text-[10px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {tpl.description}
                </div>
              </button>
            ))}
          </div>

          {activeWf && (
            <div className="space-y-1.5">
              <h2 className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Add Step to Canvas
              </h2>
              <div className="grid grid-cols-1 gap-1">
                {STEP_PALETTE.map((step) => (
                  <button
                    key={step.kind}
                    type="button"
                    onClick={() => addStepNode(step.kind, step.label)}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer text-left"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                  >
                    <span className="truncate">+ {step.label}</span>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: step.color }} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>

        {/* Center Visual DAG Canvas */}
        <div className="flex-1 min-w-0 relative" style={{ backgroundColor: 'var(--bg)' }}>
          {!activeWf ? (
            <div className="h-full flex items-center justify-center p-6">
              <div
                className="max-w-md rounded-[12px] border p-5 space-y-3 text-center"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <h2 className="text-sm font-semibold">Build your first OpenDKG Agent Workflow</h2>
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  Pick a starter template on the left to connect DKG Sidekick captures, AI agent Working Memory staging, Human Curator Approval gates, and Shared Working Memory or self-hosted n8n.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void createFromTemplate(STARTER_TEMPLATES[0]!)}
                  className="px-3.5 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  Create Sidekick → SWM Pipeline
                </button>
              </div>
            </div>
          ) : (
            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              fitView
            >
              <Background gap={20} size={1} />
              <Controls />
            </ReactFlow>
          )}
        </div>

        {/* Right Panel: Run Trace & n8n Bridge */}
        <aside
          className="w-80 border-l flex flex-col shrink-0 overflow-hidden"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="p-2 border-b flex gap-1" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => setRightTab('trace')}
              className="flex-1 py-1 rounded-[6px] text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: rightTab === 'trace' ? 'var(--accent)' : 'var(--surface-2)',
                color: rightTab === 'trace' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              Run Trace
            </button>
            <button
              type="button"
              onClick={() => setRightTab('n8n')}
              className="flex-1 py-1 rounded-[6px] text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: rightTab === 'n8n' ? 'var(--accent)' : 'var(--surface-2)',
                color: rightTab === 'n8n' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              n8n Bridge
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
            {rightTab === 'trace' ? (
              latestRun ? (
                <>
                  <div className="rounded-[8px] border p-2.5 space-y-1" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between font-semibold">
                      <span>Run {latestRun.id}</span>
                      <span
                        className="px-1.5 py-0.5 rounded text-[10px] uppercase"
                        style={{
                          color: latestRun.status === 'completed' ? 'var(--success)' : 'var(--warning)'
                        }}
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
                      style={{
                        backgroundColor: 'rgba(217, 119, 6, 0.12)',
                        borderColor: 'var(--warning)'
                      }}
                    >
                      <div className="font-semibold" style={{ color: 'var(--warning)' }}>
                        Human Curator Approval Required
                      </div>
                      <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        This pipeline paused before publishing to Shared Working Memory / Verified Memory. Review the staged Working Memory finding and approve below (or from Inbox).
                      </p>
                      {props.principalKind === 'human' ? (
                        <button
                          type="button"
                          disabled={busy}
                          title="Approve the Human Curator Gate and resume publishing to SWM / Verified Memory"
                          onClick={() => void runCurrentWorkflow(true)}
                          className="w-full py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                          style={{ backgroundColor: 'var(--success)' }}
                        >
                          {busy ? 'Approving…' : '✓ Approve Gate & Continue to SWM'}
                        </button>
                      ) : (
                        <div className="text-[11px] font-medium" style={{ color: 'var(--warning)' }}>
                          Only a Human Curator can approve this gate.
                        </div>
                      )}
                    </div>
                  )}

                  <div className="space-y-2">
                    {latestRun.steps.map((step, idx) => (
                      <div
                        key={`${step.nodeId}-${idx}`}
                        className="rounded-[8px] border p-2.5 space-y-1"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                      >
                        <div className="flex items-center justify-between gap-1 font-medium">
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
                </>
              ) : (
                <div style={{ color: 'var(--text-secondary)' }}>
                  Click <strong>Run Workflow</strong> to execute this pipeline and inspect each step&apos;s provenance trace.
                </div>
              )
            ) : (
              <div className="space-y-3">
                <div className="rounded-[8px] border p-2.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                  <div className="font-semibold">OpenDKG n8n Community Node</div>
                  <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Connect self-hosted n8n (Slack, Telegram, Discord, Email, 400+ apps) directly to Working Memory &amp; Shared Working Memory using <code>n8n-nodes-origintrail-dkg</code>.
                  </p>
                  <div className="font-mono text-[10px] p-2 rounded border" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
                    npm install n8n-nodes-origintrail-dkg
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Webhook trigger URL:
                  </div>
                  <div className="font-mono text-[10px] p-1.5 rounded border break-all" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
                    {activeWf
                      ? `${window.location.origin}/api/v1/workflows/${activeWf.id}/run`
                      : `${window.location.origin}/api/v1/workflows/<id>/run`}
                  </div>
                </div>

                {n8nExportJson ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">Exported n8n JSON</span>
                      <a
                        href={`data:application/json;charset=utf-8,${encodeURIComponent(n8nExportJson)}`}
                        download={`${activeWf?.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'opendkg-workflow'}.n8n.json`}
                        className="underline font-medium"
                        style={{ color: 'var(--accent)' }}
                      >
                        Download .json
                      </a>
                    </div>
                    <pre
                      className="rounded-[8px] border p-2 text-[10px] font-mono overflow-auto max-h-72"
                      style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
                    >
                      {n8nExportJson}
                    </pre>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy || !activeWf}
                    onClick={() => void handleExportN8n()}
                    className="w-full py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    Generate n8n Import JSON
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
