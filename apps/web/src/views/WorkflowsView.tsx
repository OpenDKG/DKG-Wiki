// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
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
  type NodeProps,
  type ReactFlowInstance
} from '@xyflow/react'
import {
  formatErrorSentence,
  type AiHarnessItem,
  type ApiClient,
  type WorkflowGraphNodeDto,
  type WorkflowRecordDto,
  type WorkflowRunDto
} from '../api/client'
import type { MemberRow, NodeEnvelope } from '../api/types'
import type { AppRoute } from '../lib/routes'
import { CollapsibleSection } from '../components/CollapsibleSection'
import {
  CHANNEL_OPTIONS,
  PIPELINE_DIFFICULTY_META,
  SCHEDULE_OPTIONS,
  STARTER_TEMPLATES,
  STEP_META_BY_KIND,
  STEP_PALETTE,
  formatPipelineDescription,
  parsePipelineMeta,
  type PipelineDifficulty,
  type WorkflowChannelKind
} from '../components/workflows/WorkflowTemplates'

interface WorkflowsViewProps {
  simpleMode?: boolean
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

interface RichStepNodeData extends Record<string, unknown> {
  stepNumber: number
  kind: WorkflowGraphNodeDto['kind']
  label: string
  description: string
  assigneeName: string
  channel: WorkflowChannelKind
  targetAccount: string
  schedule: string
  runStatus?: 'completed' | 'awaiting_approval' | 'skipped'
  onInlineChange?: (nodeId: string, patch: Partial<RichStepNodeData>) => void
}

function WorkflowStepCard({ id, data, selected }: NodeProps) {
  const d = data as RichStepNodeData
  const meta = STEP_META_BY_KIND.get(d.kind) ?? STEP_PALETTE[3]!
  const chOpt = CHANNEL_OPTIONS.find((c) => c.id === d.channel)
  const schedLabel = SCHEDULE_OPTIONS.find((s) => s.id === d.schedule)?.label
  const [editingField, setEditingField] = useState<'label' | 'description' | 'account' | null>(null)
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
      data-custom-context-menu="true"
      title={`${d.label} — Double-click text to edit inline, right-click for Copy/Duplicate/Delete`}
      className="rounded-[10px] border-2 shadow-sm w-[248px] text-left transition-all"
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
        {d.runStatus ? (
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
        ) : d.schedule && d.schedule !== 'manual' ? (
          <span className="px-1.5 py-0.2 rounded bg-black/20 text-[9px] normal-case">{schedLabel ?? d.schedule}</span>
        ) : null}
      </div>

      {/* Main Inline-Editable Content */}
      <div className="p-2.5 space-y-1.5">
        {editingField === 'label' ? (
          <input
            autoFocus
            type="text"
            value={d.label}
            onChange={(e) => d.onInlineChange?.(id, { label: e.target.value })}
            onBlur={() => setEditingField(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === 'Escape') setEditingField(null)
            }}
            className="nodrag nopan w-full rounded border px-1.5 py-0.5 text-xs font-semibold outline-none"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
          />
        ) : (
          <div
            onDoubleClick={(e) => {
              e.stopPropagation()
              setEditingField('label')
            }}
            className="text-xs font-semibold leading-snug cursor-text"
            style={{ color: 'var(--text-primary)' }}
          >
            {d.label}
          </div>
        )}

        {editingField === 'description' ? (
          <textarea
            autoFocus
            rows={2}
            value={d.description}
            onChange={(e) => d.onInlineChange?.(id, { description: e.target.value })}
            onBlur={() => setEditingField(null)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditingField(null)
            }}
            className="nodrag nopan w-full rounded border px-1.5 py-0.5 text-[10px] outline-none resize-none"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
          />
        ) : (
          <div
            onDoubleClick={(e) => {
              e.stopPropagation()
              setEditingField('description')
            }}
            className="text-[10px] leading-snug line-clamp-2 cursor-text"
            style={{ color: 'var(--text-secondary)' }}
          >
            {d.description}
          </div>
        )}

        {d.channel && d.channel !== 'internal' && (
          editingField === 'account' ? (
            <input
              autoFocus
              type="text"
              value={d.targetAccount}
              onChange={(e) => d.onInlineChange?.(id, { targetAccount: e.target.value })}
              onBlur={() => setEditingField(null)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') setEditingField(null)
              }}
              placeholder={chOpt?.placeholder ?? '@handle'}
              className="nodrag nopan w-full rounded border px-1.5 py-0.5 text-[10px] font-mono outline-none"
              style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
            />
          ) : (
            <div
              onDoubleClick={(e) => {
                e.stopPropagation()
                setEditingField('account')
              }}
              className="px-2 py-0.5 rounded border text-[10px] font-mono truncate cursor-text"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--accent)' }}
            >
              {chOpt?.badge ?? d.channel} {d.targetAccount || chOpt?.label}
            </div>
          )
        )}

        <div
          className="pt-1 border-t flex items-center justify-between text-[10px]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-disabled)' }}
        >
          <span className="truncate">
            Owner: <strong style={{ color: 'var(--text-secondary)' }}>{d.assigneeName}</strong>
          </span>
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
  defaultAgentName: string,
  onInlineChange?: (nodeId: string, patch: Partial<RichStepNodeData>) => void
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
    const channel = (typeof cfg.channel === 'string' ? cfg.channel : 'internal') as WorkflowChannelKind
    const targetAccount = typeof cfg.targetAccount === 'string' ? cfg.targetAccount : ''
    const schedule = typeof cfg.schedule === 'string' ? cfg.schedule : 'manual'

    return {
      id: n.id,
      type: 'stepCard',
      position: { x: n.x ?? 30 + idx * 270, y: n.y ?? 110 },
      data: {
        stepNumber: idx + 1,
        kind: n.kind,
        label: n.label,
        description,
        assigneeName,
        channel,
        targetAccount,
        schedule,
        runStatus: statusByNode.get(n.id),
        onInlineChange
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
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null)
  const [rightTab, setRightTab] = useState<'trace' | 'deliverables' | 'n8n'>('trace')
  const [leftPanelOpen, setLeftPanelOpen] = useState(true)
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [chiefGoal, setChiefGoal] = useState('')
  const [chiefRefineInput, setChiefRefineInput] = useState('')
  const [pendingUserMsg, setPendingUserMsg] = useState<string | null>(null)
  const [thinkingSeconds, setThinkingSeconds] = useState(0)
  const [runningPipeline, setRunningPipeline] = useState(false)
  const [difficultyFilter, setDifficultyFilter] = useState<'all' | PipelineDifficulty>('all')

  const queuePipelineToTaskBoard = async (wf: WorkflowRecordDto) => {
    if (!props.projectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const meta = parsePipelineMeta(wf.description)
      const diffMeta = PIPELINE_DIFFICULTY_META[meta.difficulty]
      const stepsSummary = wf.nodes.map((n, i) => `${i + 1}. ${n.label}`).join('\n')
      await props.api.createTask({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        title: `[${diffMeta.shortLabel.toUpperCase()}] ${wf.title}`,
        body: `Queued from Pipeline: **${wf.title}**\n- **Difficulty:** ${diffMeta.label}\n- **Recommended Agents:** ${meta.recommendedAgents}\n- **Human-in-the-Loop:** ${meta.humanInTheLoop ? 'Required before final publish/merge' : 'Autonomous'}\n\n### Pipeline Steps\n${stepsSummary}`,
        acceptanceCriteria: [
          `Difficulty tier: ${diffMeta.shortLabel} (${meta.recommendedAgents})`,
          ...(meta.humanInTheLoop ? ['Pause for Human-in-the-Loop approval before final ship'] : [])
        ]
      })
      setNotice(`⛏️ Queued "${wf.title}" onto Task Board (${diffMeta.shortLabel} · ${meta.recommendedAgents}).`)
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }
  const [runningSeconds, setRunningSeconds] = useState(0)
  const [chiefChatOpen, setChiefChatOpen] = useState(true)
  const [chiefHarnesses, setChiefHarnesses] = useState<AiHarnessItem[]>([])
  const [chiefHarnessId, setChiefHarnessId] = useState<string>('')
  const [chiefModel, setChiefModel] = useState<string>('')
  const [undoStack, setUndoStack] = useState<Array<{ nodes: Node[]; edges: Edge[] }>>([])
  const [redoStack, setRedoStack] = useState<Array<{ nodes: Node[]; edges: Edge[] }>>([])
  const [latestRun, setLatestRun] = useState<WorkflowRunDto | null>(null)
  const [n8nExportJson, setN8nExportJson] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const rfInstanceRef = useRef<ReactFlowInstance | null>(null)
  const chiefChatEndRef = useRef<HTMLDivElement | null>(null)
  const rfNodesRef = useRef<Node[]>([])
  const rfEdgesRef = useRef<Edge[]>([])
  rfNodesRef.current = rfNodes
  rfEdgesRef.current = rfEdges

  const members = props.members ?? []
  const agents = useMemo(() => members.filter((m) => m.kind === 'agent'), [members])
  const defaultAgentName = agents[0]?.displayName ?? 'AI Agent (unassigned)'

  const pushUndoSnapshot = useCallback(() => {
    setUndoStack((prev) => [...prev.slice(-39), { nodes: rfNodesRef.current, edges: rfEdgesRef.current }])
    setRedoStack([])
  }, [])

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev
      const snap = prev[prev.length - 1]!
      setRedoStack((r) => [...r.slice(-39), { nodes: rfNodesRef.current, edges: rfEdgesRef.current }])
      setRfNodes(snap.nodes)
      setRfEdges(snap.edges)
      setNotice('Undid last workflow change.')
      return prev.slice(0, -1)
    })
  }, [setRfNodes, setRfEdges])

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev
      const snap = prev[prev.length - 1]!
      setUndoStack((u) => [...u.slice(-39), { nodes: rfNodesRef.current, edges: rfEdgesRef.current }])
      setRfNodes(snap.nodes)
      setRfEdges(snap.edges)
      setNotice('Redid workflow change.')
      return prev.slice(0, -1)
    })
  }, [setRfNodes, setRfEdges])

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' && !ev.shiftKey) {
        ev.preventDefault()
        handleUndo()
      } else if (
        (ev.ctrlKey || ev.metaKey) &&
        (ev.key.toLowerCase() === 'y' || (ev.key.toLowerCase() === 'z' && ev.shiftKey))
      ) {
        ev.preventDefault()
        handleRedo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleUndo, handleRedo])

  useEffect(() => {
    if (!pendingUserMsg) {
      setThinkingSeconds(0)
      return
    }
    const start = Date.now()
    setThinkingSeconds(1)
    const id = window.setInterval(() => {
      setThinkingSeconds(Math.max(1, Math.round((Date.now() - start) / 1000)))
    }, 1000)
    return () => window.clearInterval(id)
  }, [pendingUserMsg])

  useEffect(() => {
    if (!runningPipeline) {
      setRunningSeconds(0)
      return
    }
    const start = Date.now()
    setRunningSeconds(1)
    const id = window.setInterval(() => {
      setRunningSeconds(Math.max(1, Math.round((Date.now() - start) / 1000)))
    }, 1000)
    return () => window.clearInterval(id)
  }, [runningPipeline])

  useEffect(() => {
    if (!chiefChatOpen) return
    chiefChatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [activeWf?.chiefHistory?.length, chiefChatOpen, pendingUserMsg])

  useEffect(() => {
    if (typeof props.api.getAiHarnesses !== 'function') return
    void props.api
      .getAiHarnesses()
      .then((res) => {
        if (!res || !Array.isArray(res.harnesses)) return
        setChiefHarnesses(res.harnesses)
        setChiefHarnessId(res.activeHarnessId ?? res.autoDetectedHarnessId ?? '')
        setChiefModel(res.selectedModel ?? res.autoDetectedModel ?? '')
      })
      .catch(() => undefined)
  }, [props.api])

  const activeChiefHarness = useMemo(
    () => chiefHarnesses.find((h) => h.id === chiefHarnessId) ?? null,
    [chiefHarnesses, chiefHarnessId]
  )

  const handleChiefHarnessChange = async (nextHarnessId: string) => {
    const item = chiefHarnesses.find((h) => h.id === nextHarnessId)
    const nextModel = item?.detectedModel ?? item?.availableModels?.[0] ?? ''
    setChiefHarnessId(nextHarnessId)
    setChiefModel(nextModel)
    if (typeof props.api.updateAiHarnessSelection !== 'function') return
    try {
      const saved = await props.api.updateAiHarnessSelection({
        activeHarnessId: nextHarnessId || null,
        selectedModel: nextModel || null
      })
      setChiefHarnesses(saved.harnesses)
      setChiefHarnessId(saved.activeHarnessId ?? '')
      setChiefModel(saved.selectedModel ?? '')
      setNotice(`Chief switched to ${item?.name ?? nextHarnessId}${saved.selectedModel ? ` (${saved.selectedModel})` : ''}.`)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handleChiefModelChange = async (nextModel: string) => {
    setChiefModel(nextModel)
    if (typeof props.api.updateAiHarnessSelection !== 'function') return
    try {
      const saved = await props.api.updateAiHarnessSelection({
        activeHarnessId: chiefHarnessId || null,
        selectedModel: nextModel || null
      })
      setChiefModel(saved.selectedModel ?? nextModel)
      setNotice(`Chief model set to ${nextModel}.`)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handleInlineNodeChange = useCallback(
    (nodeId: string, patch: Partial<RichStepNodeData>) => {
      pushUndoSnapshot()
      setRfNodes((nds) => nds.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)))
    },
    [setRfNodes, pushUndoSnapshot]
  )

  const selectWorkflow = useCallback(
    (wf: WorkflowRecordDto) => {
      const run = wf.runs[0] ?? null
      setActiveWf(wf)
      setLatestRun(run)
      setRfNodes(toFlowNodes(wf.nodes, run, defaultAgentName, handleInlineNodeChange))
      setRfEdges(toFlowEdges(wf.edges))
      setUndoStack([])
      setRedoStack([])
      setSelectedNodeId(null)
      setNodeMenu(null)
      setN8nExportJson('')
    },
    [setRfNodes, setRfEdges, defaultAgentName, handleInlineNodeChange]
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
        description: formatPipelineDescription(
          tpl.description,
          tpl.difficulty,
          tpl.recommendedAgents,
          tpl.humanInTheLoop
        ),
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

  const addStepNode = (kind: WorkflowGraphNodeDto['kind'], label: string, dropPos?: { x: number; y: number }) => {
    pushUndoSnapshot()
    const meta = STEP_META_BY_KIND.get(kind) ?? STEP_PALETTE[3]!
    const id = `n_${Date.now().toString(36).slice(-5)}`
    const x = dropPos ? Math.round(dropPos.x) : 40 + rfNodes.length * 270
    const y = dropPos ? Math.round(dropPos.y) : 110
    const newNode: Node = {
      id,
      type: 'stepCard',
      position: { x, y },
      data: {
        stepNumber: rfNodes.length + 1,
        kind,
        label,
        description: meta.defaultDesc,
        assigneeName: kind === 'agent_triage' || kind === 'stage_wm' ? defaultAgentName : meta.defaultActor,
        channel: kind === 'n8n_webhook' ? 'x.com' : 'internal',
        targetAccount: '',
        schedule: 'manual',
        onInlineChange: handleInlineNodeChange
      } satisfies RichStepNodeData
    }
    const prevLast = rfNodes[rfNodes.length - 1]
    setRfNodes((nds) => [...nds, newNode])
    if (prevLast && !dropPos) {
      setRfEdges((eds) =>
        addEdge({ id: `e_${prevLast.id}_${id}`, source: prevLast.id, target: id, animated: true }, eds)
      )
    }
    setSelectedNodeId(id)
  }

  const duplicateNode = (nodeId: string) => {
    const orig = rfNodes.find((n) => n.id === nodeId)
    if (!orig) return
    pushUndoSnapshot()
    const id = `n_${Date.now().toString(36).slice(-5)}`
    const clone: Node = {
      ...orig,
      id,
      position: { x: orig.position.x + 36, y: orig.position.y + 44 },
      data: {
        ...(orig.data as RichStepNodeData),
        stepNumber: rfNodes.length + 1,
        onInlineChange: handleInlineNodeChange
      }
    }
    setRfNodes((nds) => [...nds, clone])
    setSelectedNodeId(id)
    setNodeMenu(null)
  }

  const handleCanvasDrop = (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault()
    const raw = ev.dataTransfer.getData('application/x-opendkg-wf-step')
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as { kind: WorkflowGraphNodeDto['kind']; label: string }
      const pos = rfInstanceRef.current?.screenToFlowPosition({ x: ev.clientX, y: ev.clientY }) ?? {
        x: 160,
        y: 140
      }
      addStepNode(parsed.kind, parsed.label, pos)
    } catch {
      // ignore invalid drag data
    }
  }

  const deleteSelectedNode = useCallback(
    (nodeId?: string) => {
      const targetId = nodeId ?? selectedNodeId
      if (!targetId) return
      pushUndoSnapshot()
      setRfNodes((nds) =>
        nds
          .filter((n) => n.id !== targetId)
          .map((n, idx) => ({ ...n, data: { ...n.data, stepNumber: idx + 1 } }))
      )
      setRfEdges((eds) => eds.filter((e) => e.source !== targetId && e.target !== targetId))
      setSelectedNodeId(null)
    },
    [selectedNodeId, setRfNodes, setRfEdges, pushUndoSnapshot]
  )

  const updateSelectedNodeData = (patch: Partial<RichStepNodeData>) => {
    if (!selectedNodeId) return
    setRfNodes((nds) =>
      nds.map((n) => (n.id === selectedNodeId ? { ...n, data: { ...n.data, ...patch } } : n))
    )
  }

  const onConnect = useCallback(
    (connection: Connection) => {
      pushUndoSnapshot()
      setRfEdges((eds) => addEdge({ ...connection, animated: true, style: { stroke: '#6366f1', strokeWidth: 2 } }, eds))
    },
    [setRfEdges, pushUndoSnapshot]
  )

  const saveCurrentWorkflow = async (manageBusy = true): Promise<WorkflowRecordDto | null> => {
    if (!activeWf) return null
    if (manageBusy) setBusy(true)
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
            assigneeName: d.assigneeName,
            channel: d.channel,
            targetAccount: d.targetAccount,
            schedule: d.schedule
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
      if (manageBusy) setBusy(false)
    }
  }

  const runCurrentWorkflow = async (forceApproved?: boolean) => {
    if (!activeWf || runningPipeline) return
    setBusy(true)
    setRunningPipeline(true)
    setRightTab('trace')
    setRightPanelOpen(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await saveCurrentWorkflow(false)
      const wfToUse = saved ?? activeWf
      const approved = props.principalKind === 'human' && forceApproved === true
      const res = await props.api.runWorkflow(wfToUse.id, {
        input: wfToUse.title,
        humanApproved: approved
      })
      setLatestRun(res.run)
      setRfNodes(toFlowNodes(wfToUse.nodes, res.run, defaultAgentName, handleInlineNodeChange))
      setRightTab('trace')
      setRightPanelOpen(true)
      const count = res.run.collectedItems?.length ?? 0
      setNotice(
        res.run.status === 'awaiting_approval'
          ? `Pipeline paused at Human Gate (${count} live item(s)) — review generated output on the right.`
          : `Pipeline completed (${res.run.steps.length} steps, report saved to Wiki).`
      )
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setRunningPipeline(false)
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
      setRightTab('deliverables')
      setRightPanelOpen(true)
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
    setPendingUserMsg(text)
    try {
      const res = await props.api.chiefRefineWorkflow(activeWf.id, text)
      if (res.actions.length > 0) {
        pushUndoSnapshot()
        setNotice(`Chief updated workflow: ${res.actions.join(' · ')}`)
      }
      setActiveWf(res.workflow)
      setWorkflows((prev) => prev.map((w) => (w.id === res.workflow.id ? res.workflow : w)))
      const nextRun = res.run ?? latestRun
      if (res.run) {
        setLatestRun(res.run)
        setRightTab('trace')
        setRightPanelOpen(true)
      }
      setRfNodes(toFlowNodes(res.workflow.nodes, nextRun, defaultAgentName, handleInlineNodeChange))
      setRfEdges(toFlowEdges(res.workflow.edges))
      await props.onWorkspaceChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
      setChiefRefineInput(text)
    } finally {
      setPendingUserMsg(null)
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
      setRightPanelOpen(true)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const selectedNode = selectedNodeId ? rfNodes.find((n) => n.id === selectedNodeId) : null
  const selectedData = selectedNode ? (selectedNode.data as RichStepNodeData) : null

  if (props.simpleMode) {
    const quickIdeas = [
      'Plan my tasks for this week',
      'Summarize my recent notes into a Page',
      'Create a step-by-step launch checklist',
      'Write a short team progress update'
    ]
    return (
      <section className="w-full max-w-4xl mx-auto p-6 space-y-6" data-testid="workflows-view">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">🤖 AI Helper</h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Tell AI what you need help with in plain words, or pick a ready-made helper below.
          </p>
        </div>

        <div
          className="rounded-xl border p-5 space-y-3"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <label htmlFor="simple-ai-goal" className="block text-sm font-semibold">
            What should AI do for you?
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id="simple-ai-goal"
              type="text"
              value={chiefGoal}
              onChange={(e) => setChiefGoal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && chiefGoal.trim() && !busy) {
                  e.preventDefault()
                  void handleChiefDispatch()
                }
              }}
              placeholder="Type anything… e.g. Plan our project and create tasks"
              className="flex-1 rounded-lg border px-3.5 py-2.5 text-sm"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              disabled={busy || !chiefGoal.trim()}
              onClick={() => void handleChiefDispatch()}
              className="px-5 py-2.5 rounded-lg text-sm font-semibold text-white cursor-pointer disabled:opacity-50 shrink-0"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {busy ? 'Working…' : 'Ask AI →'}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {quickIdeas.map((idea) => (
              <button
                key={idea}
                type="button"
                onClick={() => setChiefGoal(idea)}
                className="px-2.5 py-1 rounded-full border text-xs cursor-pointer hover:opacity-85"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                ✨ {idea}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-lg border px-4 py-3 text-sm" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="rounded-lg border px-4 py-3 text-sm" style={{ borderColor: 'var(--success)', color: 'var(--success)' }}>
            {notice}
          </div>
        )}

        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
              Agent Pipelines &amp; Queue (by Difficulty)
            </h2>
            <div className="flex flex-wrap items-center gap-1 text-[11px]">
              {(['all', 'easy', 'medium', 'hard', 'human'] as const).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  onClick={() => setDifficultyFilter(tier)}
                  className="px-2 py-0.5 rounded-full border cursor-pointer"
                  style={{
                    backgroundColor: difficultyFilter === tier ? 'var(--accent)' : 'var(--surface-2)',
                    borderColor: difficultyFilter === tier ? 'var(--accent)' : 'var(--border)',
                    color: difficultyFilter === tier ? '#fff' : 'var(--text-secondary)'
                  }}
                >
                  {tier === 'all' ? 'All Tiers' : PIPELINE_DIFFICULTY_META[tier].label}
                </button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {workflows
              .filter((wf) => difficultyFilter === 'all' || parsePipelineMeta(wf.description).difficulty === difficultyFilter)
              .map((wf) => {
                const meta = parsePipelineMeta(wf.description)
                const diff = PIPELINE_DIFFICULTY_META[meta.difficulty]
                return (
                  <div
                    key={wf.id}
                    className="rounded-xl border p-4 flex flex-col justify-between gap-3"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="px-2 py-0.5 rounded-full text-[10px] font-semibold text-white"
                          style={{ backgroundColor: diff.color }}
                        >
                          {diff.label}
                        </span>
                        {meta.humanInTheLoop && (
                          <span
                            className="px-2 py-0.5 rounded-full text-[10px] font-medium border"
                            style={{ borderColor: '#d97706', color: '#f59e0b' }}
                          >
                            👤 Human Loop
                          </span>
                        )}
                      </div>
                      <div className="text-sm font-semibold">{wf.title}</div>
                      <div className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                        Best for: {meta.recommendedAgents}
                      </div>
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {meta.cleanDescription || 'Automated pipeline ready to queue or run.'}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                        {wf.nodes.length} steps
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy || runningPipeline}
                          onClick={() => void queuePipelineToTaskBoard(wf)}
                          className="px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-50"
                          style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
                          title="Push a difficulty-rated task onto Task Board for agents to pick up"
                        >
                          ⛏️ Queue for Agents
                        </button>
                        <button
                          type="button"
                          disabled={busy || runningPipeline}
                          onClick={async () => {
                            setActiveWf(wf)
                            setBusy(true)
                            setError(null)
                            setNotice(null)
                            try {
                              const res = await props.api.runWorkflow(wf.id, {
                                input: wf.title,
                                humanApproved: props.principalKind === 'human'
                              })
                              setNotice(`Done! "${wf.title}" finished (${res.run.steps.length} steps).`)
                              await props.onWorkspaceChanged()
                            } catch (err) {
                              setError(formatErrorSentence(err))
                            } finally {
                              setBusy(false)
                            }
                          }}
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                          style={{ backgroundColor: 'var(--success)' }}
                        >
                          ▶ Run
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            {workflows.length === 0 &&
              STARTER_TEMPLATES.filter((t) => difficultyFilter === 'all' || t.difficulty === difficultyFilter).map((tpl) => {
                const diff = PIPELINE_DIFFICULTY_META[tpl.difficulty]
                return (
                  <div
                    key={tpl.id}
                    className="rounded-xl border p-4 flex flex-col justify-between gap-3"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="px-2 py-0.5 rounded-full text-[10px] font-semibold text-white"
                          style={{ backgroundColor: diff.color }}
                        >
                          {diff.label}
                        </span>
                        {tpl.humanInTheLoop && (
                          <span
                            className="px-2 py-0.5 rounded-full text-[10px] font-medium border"
                            style={{ borderColor: '#d97706', color: '#f59e0b' }}
                          >
                            👤 Human Loop
                          </span>
                        )}
                      </div>
                      <div className="text-sm font-semibold">{tpl.title}</div>
                      <div className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                        Best for: {tpl.recommendedAgents}
                      </div>
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {tpl.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void createFromTemplate(tpl)}
                      className="self-end px-3 py-1.5 rounded-lg text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      + Add Pipeline
                    </button>
                  </div>
                )
              })}
          </div>
        </div>
      </section>
    )
  }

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
          <button
            type="button"
            onClick={() => setLeftPanelOpen((v) => !v)}
            title="Show or hide Workflows & Templates sidebar for more canvas room"
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              borderColor: leftPanelOpen ? 'var(--accent)' : 'var(--border)',
              color: leftPanelOpen ? 'var(--accent)' : 'var(--text-primary)'
            }}
          >
            {leftPanelOpen ? '◧ Hide List' : '◧ Workflows'}
          </button>
          {activeWf && (
            <>
              <button
                type="button"
                disabled={undoStack.length === 0}
                onClick={handleUndo}
                title="Undo last workflow change (Ctrl+Z)"
                aria-label="Undo workflow change"
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-40"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                ↶ Undo{undoStack.length > 0 ? ` (${undoStack.length})` : ''}
              </button>
              <button
                type="button"
                disabled={redoStack.length === 0}
                onClick={handleRedo}
                title="Redo workflow change (Ctrl+Y)"
                aria-label="Redo workflow change"
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-40"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                ↷ Redo
              </button>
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
                disabled={busy || runningPipeline}
                onClick={() => void runCurrentWorkflow(false)}
                className="px-3.5 py-1 rounded-[6px] text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                {runningPipeline ? `⏳ Running… (${runningSeconds}s)` : '▶ Run Pipeline'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setRightTab('trace')
                  setRightPanelOpen((v) => !v)
                }}
                title="Show or hide Results, Deliverables, and n8n panel"
                className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                style={{
                  borderColor: rightPanelOpen ? 'var(--accent)' : 'var(--border)',
                  color: rightPanelOpen ? 'var(--accent)' : 'var(--text-primary)'
                }}
              >
                📊 Results{latestRun?.collectedItems?.length ? ` (${latestRun.collectedItems.length})` : ''}
              </button>
              {!props.simpleMode && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleExportN8n()}
                  className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  Export n8n
                </button>
              )}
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
        {/* Left Sidebar: Collapsible +/- Sections (Your Workflows, Drag-and-Drop Steps, Ready-to-Use Pipelines) */}
        {leftPanelOpen && (
          <aside
            className="w-60 border-r p-2.5 overflow-y-auto shrink-0 space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
          <div className="flex flex-wrap gap-1 pb-1">
            {(['all', 'easy', 'medium', 'hard', 'human'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                onClick={() => setDifficultyFilter(tier)}
                className="px-1.5 py-0.5 rounded border text-[10px] cursor-pointer"
                style={{
                  backgroundColor: difficultyFilter === tier ? 'var(--accent)' : 'var(--surface-2)',
                  borderColor: difficultyFilter === tier ? 'var(--accent)' : 'var(--border)',
                  color: difficultyFilter === tier ? '#fff' : 'var(--text-secondary)'
                }}
              >
                {tier === 'all' ? 'All' : PIPELINE_DIFFICULTY_META[tier].shortLabel}
              </button>
            ))}
          </div>

          <CollapsibleSection title="Your Workflows" count={workflows.length} defaultOpen={true}>
            <div className="space-y-1">
              {workflows
                .filter((wf) => difficultyFilter === 'all' || parsePipelineMeta(wf.description).difficulty === difficultyFilter)
                .map((wf) => {
                  const active = activeWf?.id === wf.id
                  const meta = parsePipelineMeta(wf.description)
                  const diff = PIPELINE_DIFFICULTY_META[meta.difficulty]
                  return (
                    <div
                      key={wf.id}
                      className="rounded-[8px] border p-2 text-xs space-y-1"
                      style={{
                        backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                        borderColor: active ? 'var(--accent)' : 'var(--border)'
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => selectWorkflow(wf)}
                        className="w-full text-left space-y-0.5 cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-semibold truncate">{wf.title}</span>
                          <span
                            className="px-1.5 py-0.2 rounded text-[9px] font-bold text-white shrink-0"
                            style={{ backgroundColor: diff.color }}
                          >
                            {diff.shortLabel}
                          </span>
                        </div>
                        <div className="text-[10px] truncate" style={{ color: 'var(--accent)' }}>
                          {meta.recommendedAgents}
                        </div>
                        <div className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                          {wf.nodes.length} steps · {wf.runs.length} run{wf.runs.length === 1 ? '' : 's'}
                          {meta.humanInTheLoop ? ' · 👤 HITL' : ''}
                        </div>
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void queuePipelineToTaskBoard(wf)}
                        className="w-full px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--accent)', backgroundColor: 'var(--surface-1)' }}
                      >
                        ⛏️ Queue Task for Agents
                      </button>
                    </div>
                  )
                })}
            </div>
          </CollapsibleSection>

          {activeWf && (
            <CollapsibleSection
              title="Add Step to Canvas"
              count={STEP_PALETTE.length}
              defaultOpen={false}
              tooltip="Drag any step onto the canvas or click to append it"
            >
              <div className="space-y-1">
                {STEP_PALETTE.map((step) => (
                  <button
                    key={step.kind}
                    type="button"
                    draggable
                    onDragStart={(ev) => {
                      ev.dataTransfer.setData(
                        'application/x-opendkg-wf-step',
                        JSON.stringify({ kind: step.kind, label: step.label })
                      )
                      ev.dataTransfer.effectAllowed = 'copy'
                    }}
                    title={`${step.defaultDesc} (Drag onto canvas or click to add)`}
                    onClick={() => addStepNode(step.kind, step.label)}
                    className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] border text-[11px] cursor-grab active:cursor-grabbing text-left hover:opacity-90"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                  >
                    <span className="truncate">⋮⋮ {step.label}</span>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: step.color }} />
                  </button>
                ))}
              </div>
            </CollapsibleSection>
          )}

          <CollapsibleSection title="Ready-to-Use Pipelines" count={STARTER_TEMPLATES.length} defaultOpen={true}>
            <div className="space-y-1.5">
              {STARTER_TEMPLATES.filter((t) => difficultyFilter === 'all' || t.difficulty === difficultyFilter).map((tpl) => {
                const diff = PIPELINE_DIFFICULTY_META[tpl.difficulty]
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={busy}
                    title={`${tpl.title} — ${tpl.description}`}
                    onClick={() => void createFromTemplate(tpl)}
                    className="w-full text-left rounded-[8px] border p-2 text-[11px] space-y-1 cursor-pointer hover:opacity-90"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-semibold leading-snug">{tpl.title}</span>
                      <span
                        className="px-1.5 py-0.2 rounded text-[9px] font-bold text-white shrink-0"
                        style={{ backgroundColor: diff.color }}
                      >
                        {diff.shortLabel}
                      </span>
                    </div>
                    <div className="text-[10px] font-medium" style={{ color: 'var(--accent)' }}>
                      {tpl.recommendedAgents}{tpl.humanInTheLoop ? ' · 👤 Human Loop' : ''}
                    </div>
                    <div className="text-[10px] leading-snug line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                      {tpl.description}
                    </div>
                  </button>
                )
              })}
            </div>
          </CollapsibleSection>
          </aside>
        )}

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
              {/* Selected Step Inspector Bar (Rename, Description, Owner, Channel, Target Account/Handle, Schedule, Delete) */}
              {selectedData && selectedNode && (
                <div
                  className="px-3 py-2 border-b space-y-2 text-xs shrink-0"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] uppercase font-bold" style={{ color: 'var(--accent)' }}>
                      Step {selectedData.stepNumber}
                    </span>
                    <input
                      type="text"
                      aria-label="Step title"
                      title="Short name of this workflow step"
                      value={selectedData.label}
                      onChange={(e) => updateSelectedNodeData({ label: e.target.value })}
                      placeholder="Step title…"
                      className="w-44 rounded-[5px] border px-2 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <input
                      type="text"
                      aria-label="Step description"
                      title="Explain what the human or AI agent does in this step"
                      value={selectedData.description}
                      onChange={(e) => updateSelectedNodeData({ description: e.target.value })}
                      placeholder="What this step does…"
                      className="flex-1 min-w-[180px] rounded-[5px] border px-2 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <select
                      aria-label="Assign step owner"
                      title="Select which AI agent or human teammate owns this step"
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
                      title="Remove this step and its connections from the workflow"
                      onClick={() => deleteSelectedNode(selectedNode.id)}
                      className="px-2.5 py-1 rounded-[5px] border text-xs font-medium cursor-pointer"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    >
                      Delete Step
                    </button>
                  </div>

                  {/* Target Platform / Account Handle / Schedule Row */}
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label="Target channel"
                      title="Where this step delivers or executes (X.com, Email, Sidekick Reminder, GitHub PR, Slack/Telegram, n8n)"
                      value={selectedData.channel}
                      onChange={(e) => updateSelectedNodeData({ channel: e.target.value as WorkflowChannelKind })}
                      className="rounded-[5px] border px-2 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      {CHANNEL_OPTIONS.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          {ch.badge} · {ch.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      aria-label="Target account or handle"
                      title="Target username/handle (e.g. @opendkg_org), email (team@opendkg.org), or repo (OpenDKG/DKG-Wiki). API keys/logins stay safely in your connected n8n/gh/agent vault — never plain-text passwords."
                      value={selectedData.targetAccount}
                      onChange={(e) => updateSelectedNodeData({ targetAccount: e.target.value })}
                      placeholder={
                        CHANNEL_OPTIONS.find((c) => c.id === selectedData.channel)?.placeholder ??
                        '@handle, email, or repo…'
                      }
                      className="flex-1 min-w-[200px] rounded-[5px] border px-2 py-1 text-xs font-mono"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                    <select
                      aria-label="Step schedule"
                      title="Run manually, on a daily/weekly schedule, or when an event arrives"
                      value={selectedData.schedule}
                      onChange={(e) => updateSelectedNodeData({ schedule: e.target.value })}
                      className="rounded-[5px] border px-2 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      {SCHEDULE_OPTIONS.map((sc) => (
                        <option key={sc.id} value={sc.id}>
                          ⏱ {sc.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              <div
                className="flex-1 min-h-0 relative"
                onDragOver={(ev) => {
                  if (ev.dataTransfer.types.includes('application/x-opendkg-wf-step')) {
                    ev.preventDefault()
                    ev.dataTransfer.dropEffect = 'copy'
                  }
                }}
                onDrop={handleCanvasDrop}
                onClick={() => setNodeMenu(null)}
              >
                <ReactFlow
                  nodes={rfNodes}
                  edges={rfEdges}
                  nodeTypes={NODE_TYPES}
                  onInit={(inst) => {
                    rfInstanceRef.current = inst
                  }}
                  onNodesChange={onNodesChange}
                  onEdgesChange={onEdgesChange}
                  onConnect={onConnect}
                  onNodeClick={(_ev, node) => {
                    setSelectedNodeId(node.id)
                    setNodeMenu(null)
                  }}
                  onNodeContextMenu={(ev, node) => {
                    ev.preventDefault()
                    setSelectedNodeId(node.id)
                    setNodeMenu({ x: ev.clientX, y: ev.clientY, nodeId: node.id })
                  }}
                  onPaneClick={() => {
                    setSelectedNodeId(null)
                    setNodeMenu(null)
                  }}
                  deleteKeyCode="Delete"
                  minZoom={0.25}
                  fitView
                >
                  <Background gap={20} size={1} />
                  <Controls />
                </ReactFlow>

                {nodeMenu && (() => {
                  const targetNode = rfNodes.find((n) => n.id === nodeMenu.nodeId)
                  const td = targetNode?.data as RichStepNodeData | undefined
                  return (
                    <div
                      role="menu"
                      onClick={(e) => e.stopPropagation()}
                      className="fixed z-50 w-48 rounded-[10px] border p-1.5 shadow-xl text-xs space-y-0.5"
                      style={{
                        left: Math.min(nodeMenu.x, window.innerWidth - 205),
                        top: Math.min(nodeMenu.y, window.innerHeight - 180),
                        backgroundColor: 'var(--surface-1)',
                        borderColor: 'var(--border-strong)',
                        color: 'var(--text-primary)'
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(`${td?.label ?? ''}\n${td?.description ?? ''}`.trim())
                          setNotice('Copied step text.')
                          setNodeMenu(null)
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                      >
                        Copy step text
                      </button>
                      <button
                        type="button"
                        onClick={() => duplicateNode(nodeMenu.nodeId)}
                        className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                      >
                        Duplicate step
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          deleteSelectedNode(nodeMenu.nodeId)
                          setNodeMenu(null)
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded-[6px] cursor-pointer hover:opacity-80"
                        style={{ color: 'var(--danger)' }}
                      >
                        Delete step
                      </button>
                    </div>
                  )
                })()}
              </div>

              {/* Interactive Chief Workflow Chat directly below the Canvas */}
              <div
                className="border-t flex flex-col shrink-0"
                style={{
                  backgroundColor: 'var(--surface-1)',
                  borderColor: 'var(--border)',
                  height: chiefChatOpen ? '240px' : '38px'
                }}
              >
                <div
                  className="px-3 h-9 flex items-center justify-between gap-2 border-b shrink-0"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <span className="text-xs font-semibold shrink-0">🤖 Chief Workflow Chat</span>
                    <select
                      aria-label="Chief AI Harness"
                      title="Choose which local AI harness powers Chief"
                      value={chiefHarnessId}
                      onChange={(e) => void handleChiefHarnessChange(e.target.value)}
                      className="rounded-[5px] border px-1.5 py-0.5 text-[11px] font-medium cursor-pointer"
                      style={{
                        borderColor: 'var(--border)',
                        backgroundColor: 'var(--surface-1)',
                        color: 'var(--accent)'
                      }}
                    >
                      <option value="">Auto Harness</option>
                      {chiefHarnesses
                        .filter((h) => h.detected || h.running || h.id === chiefHarnessId)
                        .map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.name}
                            {h.running ? ' ●' : ''}
                          </option>
                        ))}
                    </select>
                    {(activeChiefHarness?.availableModels?.length ?? 0) > 0 && (
                      <select
                        aria-label="Chief AI Model"
                        title="Choose which model from the selected harness powers Chief"
                        value={chiefModel}
                        onChange={(e) => void handleChiefModelChange(e.target.value)}
                        className="rounded-[5px] border px-1.5 py-0.5 text-[11px] font-mono max-w-[260px] cursor-pointer"
                        style={{
                          borderColor: 'var(--border)',
                          backgroundColor: 'var(--surface-1)',
                          color: 'var(--text-primary)'
                        }}
                      >
                        {!activeChiefHarness!.availableModels.includes(chiefModel) && chiefModel && (
                          <option value={chiefModel}>{chiefModel}</option>
                        )}
                        {activeChiefHarness!.availableModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setChiefChatOpen((v) => !v)}
                    title={chiefChatOpen ? 'Collapse Chief Chat' : 'Expand Chief Chat'}
                    className="w-6 h-6 rounded border flex items-center justify-center text-xs font-bold cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    {chiefChatOpen ? '−' : '+'}
                  </button>
                </div>

                {chiefChatOpen && (
                  <>
                    <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1.5 text-xs">
                      {(activeWf.chiefHistory ?? []).length === 0 ? (
                        <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          Chat directly with Chief about this workflow — e.g.{' '}
                          <span className="font-mono">"dodaj korak za X.com @opendkg svaki dan u 9h"</span>,{' '}
                          <span className="font-mono">"obriši korak 2"</span>, or{' '}
                          <span className="font-mono">"promeni nalog u team@opendkg.org"</span>.
                        </div>
                      ) : (
                        (activeWf.chiefHistory ?? []).map((msg) => (
                          <div
                            key={msg.id}
                            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                          >
                            <div
                              className="max-w-[85%] rounded-[8px] border px-2.5 py-1.5 whitespace-pre-wrap leading-snug"
                              style={{
                                backgroundColor:
                                  msg.role === 'user' ? 'rgba(99, 102, 241, 0.14)' : 'var(--surface-2)',
                                borderColor: msg.role === 'user' ? 'var(--accent)' : 'var(--border)'
                              }}
                            >
                              <span
                                className="text-[10px] font-semibold uppercase mr-1.5"
                                style={{ color: msg.role === 'user' ? 'var(--accent)' : 'var(--text-disabled)' }}
                              >
                                {msg.role === 'user' ? 'You:' : 'Chief:'}
                              </span>
                              <span>{msg.text}</span>
                            </div>
                          </div>
                        ))
                      )}
                      {pendingUserMsg && (
                        <>
                          <div className="flex justify-end">
                            <div
                              className="max-w-[85%] rounded-[8px] border px-2.5 py-1.5 whitespace-pre-wrap leading-snug"
                              style={{ backgroundColor: 'rgba(99, 102, 241, 0.14)', borderColor: 'var(--accent)' }}
                            >
                              <span className="text-[10px] font-semibold uppercase mr-1.5" style={{ color: 'var(--accent)' }}>
                                You:
                              </span>
                              <span>{pendingUserMsg}</span>
                            </div>
                          </div>
                          <div className="flex justify-start">
                            <div
                              className="rounded-[8px] border px-3 py-2 flex items-center gap-2 text-xs animate-pulse"
                              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
                            >
                              <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: 'var(--accent)' }} />
                              <span>
                                <strong>Chief is working…</strong> ({thinkingSeconds}s · {chiefModel || activeChiefHarness?.name || 'Local Harness'})
                              </span>
                            </div>
                          </div>
                        </>
                      )}
                      <div ref={chiefChatEndRef} />
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        void handleChiefRefine()
                      }}
                      className="px-3 py-1.5 border-t flex items-center gap-2 shrink-0"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                    >
                      <input
                        type="text"
                        value={chiefRefineInput}
                        onChange={(e) => setChiefRefineInput(e.target.value)}
                        placeholder="Talk to Chief: add step, remove step #2, set @handle, assign agent, or give feedback…"
                        className="flex-1 rounded-[6px] border px-2.5 py-1 text-xs"
                        style={{
                          backgroundColor: 'var(--surface-1)',
                          borderColor: 'var(--border)',
                          color: 'var(--text-primary)'
                        }}
                      />
                      <button
                        type="submit"
                        disabled={busy || !chiefRefineInput.trim()}
                        className="px-3 py-1 rounded-[6px] text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        {busy ? 'Thinking…' : 'Send to Chief'}
                      </button>
                    </form>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {/* Collapsible Right Panel: Live Results & Output, Deliverables & n8n Bridge */}
        {rightPanelOpen && (
          <aside
            className="w-96 border-l flex flex-col shrink-0 overflow-hidden"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="p-2 border-b flex items-center gap-1" style={{ borderColor: 'var(--border)' }}>
              {(
                [
                  ['trace', '📊 Results'],
                  ['deliverables', 'Deliverables'],
                  ['n8n', 'n8n']
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setRightTab(id)}
                  className="flex-1 py-1.5 rounded-[6px] text-xs font-medium cursor-pointer"
                  style={{
                    backgroundColor: rightTab === id ? 'var(--accent)' : 'var(--surface-2)',
                    color: rightTab === id ? '#fff' : 'var(--text-secondary)'
                  }}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setRightPanelOpen(false)}
                title="Close Results panel"
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3.5 space-y-3 text-xs">
              {rightTab === 'deliverables' ? (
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
                    return (
                      <div className="space-y-3">
                        <div className="rounded-[8px] border p-3 space-y-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                          <div className="font-semibold text-sm">Project Deliverables</div>
                          {researchNode && (
                            <div className="flex items-center justify-between gap-2 p-2 rounded border" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
                              <span className="truncate font-medium">📄 {researchNode.title}</span>
                              {props.onOpenNode && (
                                <button
                                  type="button"
                                  onClick={() => props.onOpenNode!(researchNode)}
                                  className="text-xs underline shrink-0 cursor-pointer"
                                  style={{ color: 'var(--accent)' }}
                                >
                                  Open
                                </button>
                              )}
                            </div>
                          )}
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] uppercase font-semibold" style={{ color: 'var(--text-disabled)' }}>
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
                              <div className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                                No linked tasks yet.
                              </div>
                            ) : (
                              linkedTasks.map((t) => {
                                const assigneeId = typeof t.meta.assignee === 'string' ? t.meta.assignee : null
                                const assignee = assigneeId ? members.find((m) => m.principalId === assigneeId) : null
                                return (
                                  <div
                                    key={t.id}
                                    className="px-2.5 py-2 rounded border space-y-0.5"
                                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                                  >
                                    <div className="font-medium truncate">{t.title}</div>
                                    <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                                      <span>{assignee ? `🤖 ${assignee.displayName}` : 'Unassigned'}</span>
                                      <span>{t.status}</span>
                                    </div>
                                  </div>
                                )
                              })
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })()
                ) : (
                  <div style={{ color: 'var(--text-secondary)' }}>
                    Select or create a workflow to view its linked Research &amp; Tasks.
                  </div>
                )
              ) : rightTab === 'trace' ? (
                runningPipeline ? (
                  <div
                    className="rounded-[10px] border p-4 space-y-2 animate-pulse"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--accent)' }}
                  >
                    <div className="flex items-center gap-2 font-semibold text-sm" style={{ color: 'var(--accent)' }}>
                      <span>⏳ Running Pipeline… ({runningSeconds}s)</span>
                    </div>
                    <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      Executing steps, fetching live sources, and generating AI output via{' '}
                      <span className="font-mono">{chiefModel || activeChiefHarness?.name || 'Local Harness'}</span>. Results will appear here automatically.
                    </p>
                  </div>
                ) : latestRun ? (
                  <div className="space-y-3">
                    <div className="rounded-[8px] border p-3 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                      <div className="flex items-center justify-between font-semibold text-sm">
                        <span>Run {latestRun.id}</span>
                        <span
                          className="px-2 py-0.5 rounded text-[11px] uppercase"
                          style={{ color: latestRun.status === 'completed' ? 'var(--success)' : 'var(--warning)' }}
                        >
                          {latestRun.status.replace('_', ' ')}
                        </span>
                      </div>
                      <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {new Date(latestRun.finishedAt).toLocaleString()} · {latestRun.collectedItems?.length ?? 0} live result(s)
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        {latestRun.reportKey && props.onNavigate && (
                          <button
                            type="button"
                            onClick={() => props.onNavigate!({ view: 'page', nodeKey: latestRun.reportKey! })}
                            className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                            style={{ backgroundColor: 'var(--accent)' }}
                          >
                            📄 Open Report in Wiki
                          </button>
                        )}
                        {latestRun.reportMarkdown && props.projectId && props.onNavigate && (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const nb = await props.api.createNotebook({
                                  workspaceId: props.workspaceId,
                                  projectId: props.projectId,
                                  moduleId: props.moduleId,
                                  title: `Analysis: ${activeWf?.title ?? latestRun.id}`,
                                  editorDraft: latestRun.reportMarkdown
                                })
                                await props.onWorkspaceChanged()
                                props.onNavigate!({ view: 'notebook', notebookId: nb.id })
                              } catch (err) {
                                setError(formatErrorSentence(err))
                              }
                            }}
                            title="Create a Research Notebook with these results to summarize, merge, and analyze with AI"
                            className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                            style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
                          >
                            📓 Analyze in Notebook
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={async () => {
                            const top = (latestRun.collectedItems ?? [])
                              .slice(0, 3)
                              .map((it) => `• ${it.title}`)
                              .join('\n')
                            const res = await props.api.pushToSidekick({
                              workspaceId: props.workspaceId,
                              mode: 'note',
                              title: `Results: ${activeWf?.title ?? latestRun.id}`,
                              body: top || latestRun.steps.map((s) => `${s.label}: ${s.detail}`).join('\n'),
                              tags: ['workflow-results']
                            })
                            setNotice(res.ok ? 'Sent summary to DKG Sidekick!' : res.error ?? 'Sidekick offline.')
                          }}
                          className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        >
                          ⚡ Send to Sidekick
                        </button>
                      </div>
                    </div>

                    {latestRun.status === 'awaiting_approval' && (
                      <div
                        className="rounded-[8px] border p-3 space-y-2"
                        style={{ backgroundColor: 'rgba(217, 119, 6, 0.12)', borderColor: 'var(--warning)' }}
                      >
                        <div className="font-semibold" style={{ color: 'var(--warning)' }}>
                          Human Curator Approval Required
                        </div>
                        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          Review the collected results below, then click Approve to finish publishing.
                        </p>
                        {props.principalKind === 'human' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void runCurrentWorkflow(true)}
                            className="w-full py-1.5 rounded-[6px] text-xs font-semibold text-white cursor-pointer"
                            style={{ backgroundColor: 'var(--success)' }}
                          >
                            ✓ Approve Gate &amp; Finish
                          </button>
                        )}
                      </div>
                    )}

                    {latestRun.reportMarkdown && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] uppercase font-bold" style={{ color: 'var(--accent)' }}>
                          Generated Report &amp; Output
                        </div>
                        <div
                          className="rounded-[8px] border p-3 text-xs whitespace-pre-wrap leading-relaxed max-h-72 overflow-y-auto"
                          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        >
                          {latestRun.reportMarkdown}
                        </div>
                      </div>
                    )}

                    {(latestRun.collectedItems?.length ?? 0) > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] uppercase font-bold" style={{ color: 'var(--accent)' }}>
                          Live Collected Results ({latestRun.collectedItems!.length})
                        </div>
                        {latestRun.collectedItems!.map((item, idx) => (
                          <a
                            key={`${item.url}-${idx}`}
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                            className="block rounded-[8px] border p-2.5 space-y-1 hover:opacity-90"
                            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                          >
                            <div className="font-medium leading-snug" style={{ color: 'var(--text-primary)' }}>
                              {idx + 1}. {item.title}
                            </div>
                            <div className="text-[11px] flex items-center justify-between gap-2" style={{ color: 'var(--text-secondary)' }}>
                              <span>{item.source}</span>
                              <span className="truncate">{item.publishedAt}</span>
                            </div>
                          </a>
                        ))}
                      </div>
                    )}

                    <div className="space-y-1.5">
                      <div className="text-[11px] uppercase font-bold" style={{ color: 'var(--text-disabled)' }}>
                        Step Execution Trace
                      </div>
                      {latestRun.steps.map((step, idx) => (
                        <div
                          key={`${step.nodeId}-${idx}`}
                          className="rounded-[8px] border p-2.5 space-y-1"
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
                          <div className="text-xs leading-snug" style={{ color: 'var(--text-secondary)' }}>
                            {step.detail}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                    Click <strong>▶ Run Pipeline</strong> above to fetch live results, save a Wiki Research Report, and view everything here.
                  </div>
                )
              ) : (
                <div className="space-y-3">
                  <div className="rounded-[8px] border p-3 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                    <div className="font-semibold">OpenDKG n8n Community Node</div>
                    <div className="font-mono text-[11px] p-2 rounded border" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
                      npm install n8n-nodes-origintrail-dkg
                    </div>
                  </div>
                  {n8nExportJson ? (
                    <pre className="rounded-[8px] border p-2.5 text-[11px] font-mono overflow-auto max-h-80" style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}>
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
        )}
      </div>
    </div>
  )
}
