// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent } from 'react'
import * as Y from 'yjs'
import { SMART_CARD_LABELS, type SmartCardLabel, type WhiteboardElement, type WhiteboardElementKind } from '@opendkg/shared'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type {
  NodeEnvelope,
  ResolvedWhiteboardCard,
  WhiteboardExportFormat,
  WhiteboardExportResponse,
  WhiteboardRow,
  WhiteboardSnapshotRow
} from '../api/types'
import { connectWhiteboardStream, type WhiteboardAwarenessFrame, type WhiteboardStreamHandle } from '../api/ws'
import type { DrawerTab } from '../components/ContextDrawer'

interface WhiteboardViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  whiteboardId?: string
  token: string
  principalId: string
  principalName: string
  nodes: NodeEnvelope[]
  onOpenDrawer: (node: NodeEnvelope, tab: DrawerTab) => void
  onNodesChanged: () => Promise<void>
}

type ToolMode = 'select' | WhiteboardElementKind

const LOCAL_ORIGIN = 'local-user'
const REMOTE_ORIGIN = 'remote-sync'

const PALETTE_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#8b5cf6']

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function cardLabelForNodeType(type: string): SmartCardLabel {
  switch (type) {
    case 'task':
      return 'task'
    case 'decision':
      return 'decision'
    case 'github_issue':
      return 'issue'
    case 'github_pull_request':
      return 'pull_request'
    case 'file':
      return 'asset'
    default:
      return 'document'
  }
}

function readSceneElements(doc: Y.Doc): WhiteboardElement[] {
  const elementsMap = doc.getMap<Record<string, unknown>>('elements')
  const orderArray = doc.getArray<string>('order')
  const seen = new Set<string>()
  const result: WhiteboardElement[] = []

  const pushEl = (id: string, raw: Record<string, unknown> | undefined) => {
    if (!raw || seen.has(id)) return
    seen.add(id)
    result.push({
      id,
      kind: String(raw.kind ?? 'rect') as WhiteboardElementKind,
      x: Number(raw.x ?? 0),
      y: Number(raw.y ?? 0),
      w: Number(raw.w ?? 160),
      h: Number(raw.h ?? 80),
      text: typeof raw.text === 'string' ? raw.text : undefined,
      fill: typeof raw.fill === 'string' ? raw.fill : undefined,
      stroke: typeof raw.stroke === 'string' ? raw.stroke : undefined,
      fromElementId: typeof raw.fromElementId === 'string' ? raw.fromElementId : null,
      toElementId: typeof raw.toElementId === 'string' ? raw.toElementId : null,
      endX: typeof raw.endX === 'number' ? raw.endX : undefined,
      endY: typeof raw.endY === 'number' ? raw.endY : undefined,
      groupId: typeof raw.groupId === 'string' ? raw.groupId : null,
      cardId: typeof raw.cardId === 'string' ? raw.cardId : null,
      refNodeId: typeof raw.refNodeId === 'string' ? raw.refNodeId : null,
      cardLabel: typeof raw.cardLabel === 'string' ? (raw.cardLabel as SmartCardLabel) : undefined
    })
  }

  for (const id of orderArray.toArray()) {
    pushEl(id, elementsMap.get(id))
  }
  for (const [id, raw] of elementsMap.entries()) {
    pushEl(id, raw)
  }
  return result
}

export function WhiteboardView(props: WhiteboardViewProps) {
  const [boards, setBoards] = useState<WhiteboardRow[]>([])
  const [activeBoard, setActiveBoard] = useState<WhiteboardRow | null>(null)
  const [cards, setCards] = useState<ResolvedWhiteboardCard[]>([])
  const [snapshots, setSnapshots] = useState<WhiteboardSnapshotRow[]>([])
  const [elements, setElements] = useState<WhiteboardElement[]>([])

  const [tool, setTool] = useState<ToolMode>('select')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })

  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [awareness, setAwareness] = useState<Record<string, WhiteboardAwarenessFrame>>({})
  const [streamConnected, setStreamConnected] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [attachModalOpen, setAttachModalOpen] = useState(false)
  const [attachNodeId, setAttachNodeId] = useState('')
  const [attachLabel, setAttachLabel] = useState<SmartCardLabel>('document')
  const [newBoardOpen, setNewBoardOpen] = useState(false)
  const [newBoardTitle, setNewBoardTitle] = useState('')
  const [lastExport, setLastExport] = useState<WhiteboardExportResponse | null>(null)

  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const docRef = useRef<Y.Doc | null>(null)
  const undoRef = useRef<Y.UndoManager | null>(null)
  const streamRef = useRef<WhiteboardStreamHandle | null>(null)
  const dragRef = useRef<{
    kind: 'pan' | 'move'
    startClientX: number
    startClientY: number
    origX: number
    origY: number
    elementId?: string
  } | null>(null)
  const activeBoardIdRef = useRef<string | null>(null)

  const myColor = useMemo(() => {
    let hash = 0
    for (let i = 0; i < props.principalId.length; i += 1) {
      hash = (hash * 31 + props.principalId.charCodeAt(i)) | 0
    }
    return PALETTE_COLORS[Math.abs(hash) % PALETTE_COLORS.length]!
  }, [props.principalId])

  const syncElementsFromDoc = useCallback(() => {
    if (!docRef.current) return
    setElements(readSceneElements(docRef.current))
  }, [])

  const initYjsDoc = useCallback(
    (boardId: string, initialStateBase64: string) => {
      undoRef.current?.destroy()
      docRef.current?.destroy()

      const doc = new Y.Doc()
      const elementsMap = doc.getMap<Record<string, unknown>>('elements')
      const orderArray = doc.getArray<string>('order')

      if (initialStateBase64) {
        const bytes = base64ToBytes(initialStateBase64)
        if (bytes.length > 0) {
          Y.applyUpdate(doc, bytes, REMOTE_ORIGIN)
        }
      }

      const undoManager = new Y.UndoManager([elementsMap, orderArray], {
        trackedOrigins: new Set([LOCAL_ORIGIN])
      })

      const refreshUndoFlags = () => {
        setCanUndo(undoManager.canUndo())
        setCanRedo(undoManager.canRedo())
      }
      undoManager.on('stack-item-added', refreshUndoFlags)
      undoManager.on('stack-item-popped', refreshUndoFlags)
      undoManager.on('stack-cleared', refreshUndoFlags)

      doc.on('update', (update: Uint8Array, origin: unknown) => {
        setElements(readSceneElements(doc))
        if (origin === LOCAL_ORIGIN || origin === undoManager) {
          const updateBase64 = bytesToBase64(update)
          const sent = streamRef.current?.sendUpdate(updateBase64) ?? false
          if (!sent && activeBoardIdRef.current === boardId) {
            void props.api.appendWhiteboardUpdate(boardId, updateBase64).catch((err) => {
              setError(formatErrorSentence(err))
            })
          }
        }
      })

      docRef.current = doc
      undoRef.current = undoManager
      setElements(readSceneElements(doc))
      setCanUndo(false)
      setCanRedo(false)
    },
    [props.api]
  )

  const hydrateBoard = useCallback(
    async (boardId: string) => {
      const detail = await props.api.getWhiteboard(boardId)
      activeBoardIdRef.current = detail.whiteboard.id
      setActiveBoard(detail.whiteboard)
      setCards(detail.cards)
      setSnapshots(detail.snapshots)
      setSelectedId(null)
      initYjsDoc(detail.whiteboard.id, detail.stateBase64)
    },
    [props.api, initYjsDoc]
  )

  useEffect(() => {
    if (!props.workspaceId) return
    let cancelled = false
    setLoading(true)
    setError(null)

    void (async () => {
      try {
        const listed = await props.api.listWhiteboards(props.workspaceId, props.moduleId)
        if (cancelled) return

        let list = listed.items
        let targetId =
          props.whiteboardId && list.some((b) => b.id === props.whiteboardId)
            ? props.whiteboardId
            : props.whiteboardId ?? list[0]?.id

        if (!targetId && props.projectId) {
          const created = await props.api.createWhiteboard({
            workspaceId: props.workspaceId,
            projectId: props.projectId,
            moduleId: props.moduleId,
            title: 'Workspace Whiteboard'
          })
          if (cancelled) return
          list = [created.whiteboard, ...list]
          targetId = created.whiteboard.id
        }

        setBoards(list)
        if (targetId) {
          await hydrateBoard(targetId)
        }
      } catch (err) {
        if (!cancelled) setError(formatErrorSentence(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [props.api, props.workspaceId, props.projectId, props.moduleId, props.whiteboardId, hydrateBoard])

  useEffect(() => {
    return () => {
      undoRef.current?.destroy()
      docRef.current?.destroy()
    }
  }, [])

  // Connect WS for Yjs collaboration, awareness, and node:<id> live Smart Card updates
  useEffect(() => {
    if (!activeBoard?.id || !props.workspaceId || !props.token) return
    const boardId = activeBoard.id
    const handle = connectWhiteboardStream({
      workspaceId: props.workspaceId,
      whiteboardId: boardId,
      token: props.token,
      onStatus: (status) => setStreamConnected(status === 'connected'),
      onSync: (payload) => {
        if (docRef.current && payload.stateBase64) {
          const bytes = base64ToBytes(payload.stateBase64)
          if (bytes.length > 0) {
            if (payload.snapshotRevision && activeBoardIdRef.current === boardId) {
              setActiveBoard((prev) =>
                prev ? { ...prev, snapshotRevision: payload.snapshotRevision } : prev
              )
            }
            Y.applyUpdate(docRef.current, bytes, REMOTE_ORIGIN)
          }
        }
        const initial: Record<string, WhiteboardAwarenessFrame> = {}
        for (const peer of payload.awareness) {
          initial[peer.clientId] = peer
        }
        setAwareness(initial)
      },
      onUpdate: (payload) => {
        if (!docRef.current) return
        const bytes = base64ToBytes(payload.updateBase64)
        if (bytes.length > 0) {
          Y.applyUpdate(docRef.current, bytes, REMOTE_ORIGIN)
        }
      },
      onAwareness: (frame) => {
        setAwareness((prev) => ({ ...prev, [frame.clientId]: frame }))
      },
      onAwarenessRemove: (clientId) => {
        setAwareness((prev) => {
          const next = { ...prev }
          delete next[clientId]
          return next
        })
      },
      onSnapshot: () => {
        void props.api
          .listWhiteboardSnapshots(boardId)
          .then((res) => setSnapshots(res.items))
          .catch(() => undefined)
      },
      onNodeEvent: () => {
        void props.api
          .listWhiteboardCards(boardId)
          .then((res) => setCards(res.items))
          .catch(() => undefined)
      }
    })
    streamRef.current = handle
    return () => {
      handle.close()
      if (streamRef.current === handle) streamRef.current = null
      setAwareness({})
    }
  }, [activeBoard?.id, props.workspaceId, props.token, props.api])

  // Subscribe to node:<id> topics only for visible Smart Cards, batched & deduplicated
  const cardByElementId = useMemo(() => new Map(cards.map((c) => [c.elementId, c])), [cards])

  useEffect(() => {
    const visibleNodeIds = Array.from(
      new Set(
        elements
          .filter((el) => el.kind === 'smart_card')
          .map((el) => cardByElementId.get(el.id)?.refNodeId ?? el.refNodeId)
          .filter((id): id is string => Boolean(id))
      )
    )
    streamRef.current?.subscribeNodes(visibleNodeIds)
  }, [elements, cardByElementId])

  const mutateDoc = useCallback((fn: (elementsMap: Y.Map<Record<string, unknown>>, orderArray: Y.Array<string>) => void) => {
    const doc = docRef.current
    if (!doc) return
    const elementsMap = doc.getMap<Record<string, unknown>>('elements')
    const orderArray = doc.getArray<string>('order')
    doc.transact(() => fn(elementsMap, orderArray), LOCAL_ORIGIN)
    syncElementsFromDoc()
  }, [syncElementsFromDoc])

  const createElementAt = useCallback(
    (kind: WhiteboardElementKind, worldX: number, worldY: number, opts?: { text?: string; cardId?: string; refNodeId?: string | null; cardLabel?: SmartCardLabel; id?: string }) => {
      const id = opts?.id ?? `el_${crypto.randomUUID().slice(0, 8)}`
      const defaults: Record<WhiteboardElementKind, { w: number; h: number; text: string; fill: string; stroke: string }> = {
        sticky: { w: 180, h: 120, text: 'Sticky note', fill: '#fef08a', stroke: '#ca8a04' },
        text: { w: 180, h: 40, text: 'Text block', fill: 'transparent', stroke: 'transparent' },
        rect: { w: 170, h: 90, text: 'Box', fill: '#e0f2fe', stroke: '#0284c7' },
        ellipse: { w: 150, h: 90, text: 'Node', fill: '#dcfce7', stroke: '#16a34a' },
        diamond: { w: 150, h: 100, text: 'Decision', fill: '#fae8ff', stroke: '#a21caf' },
        connector: { w: 140, h: 0, text: '', fill: 'transparent', stroke: '#475569' },
        frame: { w: 380, h: 260, text: 'Group Frame', fill: '#f1f5f9', stroke: '#64748b' },
        smart_card: { w: 240, h: 112, text: opts?.text ?? 'Smart Card', fill: '#eef2ff', stroke: '#4f46e5' }
      }
      const d = defaults[kind]
      const element: Record<string, unknown> = {
        id,
        kind,
        x: Math.round(worldX),
        y: Math.round(worldY),
        w: d.w,
        h: d.h,
        text: opts?.text ?? d.text,
        fill: d.fill,
        stroke: d.stroke
      }
      if (kind === 'connector') {
        element.endX = Math.round(worldX + 140)
        element.endY = Math.round(worldY + 40)
      }
      if (opts?.cardId) element.cardId = opts.cardId
      if (opts?.refNodeId !== undefined) element.refNodeId = opts.refNodeId
      if (opts?.cardLabel) element.cardLabel = opts.cardLabel

      mutateDoc((elementsMap, orderArray) => {
        elementsMap.set(id, element)
        orderArray.push([id])
      })
      setSelectedId(id)
      return id
    },
    [mutateDoc]
  )

  const handleCanvasPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const worldX = (e.clientX - rect.left - pan.x) / zoom
    const worldY = (e.clientY - rect.top - pan.y) / zoom

    if (tool === 'smart_card') {
      setAttachModalOpen(true)
      setTool('select')
      return
    }

    if (tool !== 'select') {
      createElementAt(tool, worldX, worldY)
      setTool('select')
      return
    }

    setSelectedId(null)
    dragRef.current = {
      kind: 'pan',
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: pan.x,
      origY: pan.y
    }
  }

  const handleCanvasPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const worldX = Math.round((e.clientX - rect.left - pan.x) / zoom)
    const worldY = Math.round((e.clientY - rect.top - pan.y) / zoom)

    streamRef.current?.sendAwareness({
      name: props.principalName,
      color: myColor,
      cursor: { x: worldX, y: worldY },
      selection: selectedId ? [selectedId] : []
    })

    const drag = dragRef.current
    if (!drag) return
    const dx = e.clientX - drag.startClientX
    const dy = e.clientY - drag.startClientY

    if (drag.kind === 'pan') {
      setPan({ x: drag.origX + dx, y: drag.origY + dy })
    } else if (drag.kind === 'move' && drag.elementId) {
      const nextX = Math.round(drag.origX + dx / zoom)
      const nextY = Math.round(drag.origY + dy / zoom)
      mutateDoc((elementsMap) => {
        const current = elementsMap.get(drag.elementId!)
        if (!current) return
        const deltaX = nextX - Number(current.x ?? 0)
        const deltaY = nextY - Number(current.y ?? 0)
        const updated: Record<string, unknown> = { ...current, x: nextX, y: nextY }
        if (current.kind === 'connector' && typeof current.endX === 'number' && typeof current.endY === 'number') {
          updated.endX = current.endX + deltaX
          updated.endY = current.endY + deltaY
        }
        elementsMap.set(drag.elementId!, updated)
      })
    }
  }

  const handleCanvasPointerUp = () => {
    dragRef.current = null
  }

  const selectedElement = useMemo(
    () => elements.find((el) => el.id === selectedId) ?? null,
    [elements, selectedId]
  )

  const handleCreateBoard = async (e: FormEvent) => {
    e.preventDefault()
    if (!props.workspaceId || !props.projectId || !newBoardTitle.trim()) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.createWhiteboard({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        title: newBoardTitle.trim()
      })
      setBoards((prev) => [created.whiteboard, ...prev])
      setNewBoardOpen(false)
      setNewBoardTitle('')
      await hydrateBoard(created.whiteboard.id)
      await props.onNodesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleAttachSmartCard = async (e: FormEvent) => {
    e.preventDefault()
    if (!activeBoard) return
    setBusy(true)
    setError(null)
    try {
      const elementId = `card_${crypto.randomUUID().slice(0, 8)}`
      const targetNode = props.nodes.find((n) => n.id === attachNodeId) ?? null
      const x = Math.round((120 - pan.x) / zoom)
      const y = Math.round((100 - pan.y) / zoom)
      const resolved = await props.api.upsertWhiteboardCard(activeBoard.id, {
        elementId,
        refNodeId: attachNodeId || null,
        label: attachLabel,
        x,
        y,
        w: 240,
        h: 112
      })
      setCards((prev) => [...prev.filter((c) => c.elementId !== elementId), resolved])
      createElementAt('smart_card', x, y, {
        id: elementId,
        text: targetNode ? targetNode.title || targetNode.key : attachLabel,
        cardId: resolved.id,
        refNodeId: resolved.refNodeId,
        cardLabel: attachLabel
      })
      setAttachModalOpen(false)
      setAttachNodeId('')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteSelected = async () => {
    if (!selectedElement || !activeBoard) return
    const id = selectedElement.id
    if (selectedElement.kind === 'smart_card') {
      const card = cardByElementId.get(id)
      if (card) {
        try {
          await props.api.deleteWhiteboardCard(activeBoard.id, card.id)
          setCards((prev) => prev.filter((c) => c.id !== card.id))
        } catch (err) {
          setError(formatErrorSentence(err))
          return
        }
      }
    }
    mutateDoc((elementsMap, orderArray) => {
      elementsMap.delete(id)
      const arr = orderArray.toArray()
      const idx = arr.indexOf(id)
      if (idx >= 0) orderArray.delete(idx, 1)
    })
    setSelectedId(null)
  }

  const handleSaveSnapshot = async () => {
    if (!activeBoard) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.createWhiteboardSnapshot(activeBoard.id, 'manual')
      setActiveBoard(res.whiteboard)
      setSnapshots((prev) => [res.snapshot, ...prev.filter((s) => s.revision !== res.snapshot.revision)])
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRestoreSnapshot = async (revision: number) => {
    if (!activeBoard) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.restoreWhiteboardSnapshot(activeBoard.id, revision)
      setActiveBoard(res.whiteboard)
      setSnapshots((prev) => [res.snapshot, ...prev.filter((s) => s.revision !== res.snapshot.revision)])
      initYjsDoc(activeBoard.id, res.snapshot.stateBase64)
      await props.onNodesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleExport = async (format: WhiteboardExportFormat) => {
    if (!activeBoard) return
    setBusy(true)
    setError(null)
    try {
      const exported = await props.api.exportWhiteboard(activeBoard.id, format, activeBoard.title)
      setLastExport(exported)
      await props.onNodesChanged()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const openSmartCardNode = (card: ResolvedWhiteboardCard) => {
    if (!card.available || !card.node) return
    const existingFull = props.nodes.find((n) => n.id === card.node!.id)
    const targetNode: NodeEnvelope = existingFull ?? {
      id: card.node.id,
      type: card.node.type as NodeEnvelope['type'],
      workspaceId: props.workspaceId,
      projectId: props.projectId,
      moduleId: card.node.moduleId,
      key: card.node.key,
      title: card.node.title,
      body: '',
      status: card.node.status,
      version: 1,
      createdBy: props.principalId,
      updatedBy: props.principalId,
      createdAt: card.node.updatedAt,
      updatedAt: card.node.updatedAt,
      deletedAt: null,
      dkgRef: card.node.dkgRef,
      leaseOwner: null,
      leaseExpiresAt: null,
      meta: card.node.meta
    }
    props.onOpenDrawer(targetNode, targetNode.type === 'file' ? 'provenance' : 'chat')
  }

  if (loading && !activeBoard) {
    return (
      <div className="p-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
        Loading whiteboard…
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden" data-testid="whiteboard-view">
      {/* Toolbar */}
      <div
        className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Select whiteboard"
            value={activeBoard?.id ?? ''}
            onChange={(e) => {
              if (e.target.value) void hydrateBoard(e.target.value)
            }}
            className="rounded-[6px] border px-2 py-1 text-xs font-medium"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            {boards.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title} (rev #{b.snapshotRevision})
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setNewBoardOpen(true)}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            + New board
          </button>

          <div className="h-4 w-px mx-1" style={{ backgroundColor: 'var(--border)' }} />

          {(
            [
              ['select', 'Select'],
              ['sticky', 'Sticky'],
              ['text', 'Text'],
              ['rect', 'Rect'],
              ['ellipse', 'Ellipse'],
              ['diamond', 'Diamond'],
              ['connector', 'Connector'],
              ['frame', 'Frame'],
              ['smart_card', 'Smart Card']
            ] as [ToolMode, string][]
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => {
                if (mode === 'smart_card') {
                  setAttachModalOpen(true)
                  setTool('select')
                } else {
                  setTool(mode)
                }
              }}
              aria-pressed={tool === mode}
              className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
              style={{
                backgroundColor: tool === mode ? 'var(--accent)' : 'var(--surface-2)',
                borderColor: tool === mode ? 'var(--accent)' : 'var(--border)',
                color: tool === mode ? '#fff' : 'var(--text-primary)'
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!canUndo}
            onClick={() => undoRef.current?.undo()}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-40"
            style={{ borderColor: 'var(--border)' }}
          >
            Undo
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={() => undoRef.current?.redo()}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-40"
            style={{ borderColor: 'var(--border)' }}
          >
            Redo
          </button>

          <div className="h-4 w-px mx-1" style={{ backgroundColor: 'var(--border)' }} />

          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(0.25, Number((z - 0.15).toFixed(2))))}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            -
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1)
              setPan({ x: 0, y: 0 })
            }}
            className="px-2 py-1 rounded-[6px] border text-xs font-mono cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.15).toFixed(2))))}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            +
          </button>

          <div className="h-4 w-px mx-1" style={{ backgroundColor: 'var(--border)' }} />

          <button
            type="button"
            disabled={busy || !activeBoard}
            onClick={() => void handleExport('svg')}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            Export SVG
          </button>
          <button
            type="button"
            disabled={busy || !activeBoard}
            onClick={() => void handleExport('png')}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            Export PNG
          </button>
          <button
            type="button"
            disabled={busy || !activeBoard}
            onClick={() => void handleExport('pdf')}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            Export PDF
          </button>

          <button
            type="button"
            disabled={busy || !activeBoard}
            onClick={() => void handleSaveSnapshot()}
            className="px-2 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Save snapshot
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            History ({snapshots.length})
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="px-3 py-1.5 text-xs border-b"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
        >
          {error}
        </div>
      )}

      {lastExport && (
        <div
          className="px-3 py-1.5 text-xs border-b flex items-center justify-between gap-2"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
        >
          <span>
            Exported <strong>{lastExport.fileName}</strong> ({lastExport.byteLength} bytes) as linked file node.
          </span>
          <a
            href={`data:${lastExport.mimeType};base64,${lastExport.contentBase64}`}
            download={lastExport.fileName}
            className="underline font-medium"
            style={{ color: 'var(--accent)' }}
          >
            Download {lastExport.format.toUpperCase()}
          </a>
        </div>
      )}

      {selectedElement && (
        <div
          className="px-3 py-1.5 border-b flex flex-wrap items-center gap-2 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
        >
          <span className="font-mono uppercase" style={{ color: 'var(--text-secondary)' }}>
            {selectedElement.kind}
          </span>
          {selectedElement.kind !== 'smart_card' && selectedElement.kind !== 'connector' && (
            <input
              type="text"
              aria-label="Selected element text"
              value={selectedElement.text ?? ''}
              onChange={(e) => {
                const value = e.target.value
                mutateDoc((elementsMap) => {
                  const cur = elementsMap.get(selectedElement.id)
                  if (cur) elementsMap.set(selectedElement.id, { ...cur, text: value })
                })
              }}
              className="rounded-[6px] border px-2 py-0.5 text-xs"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
          )}
          <button
            type="button"
            onClick={() => void handleDeleteSelected()}
            className="px-2 py-0.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          >
            Delete element
          </button>
        </div>
      )}

      {/* Canvas + Optional History Panel */}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        <div
          role="region"
          aria-label="Infinite whiteboard canvas"
          data-testid="whiteboard-canvas"
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault()
              const delta = e.deltaY > 0 ? -0.1 : 0.1
              setZoom((z) => Math.min(3, Math.max(0.25, Number((z + delta).toFixed(2)))))
            } else {
              setPan((p) => ({ x: p.x - e.deltaX * 0.5, y: p.y - e.deltaY * 0.5 }))
            }
          }}
          className="flex-1 relative overflow-hidden select-none cursor-crosshair"
          style={{
            backgroundColor: 'var(--bg)',
            backgroundImage: 'radial-gradient(var(--border) 1px, transparent 1px)',
            backgroundSize: `${24 * zoom}px ${24 * zoom}px`,
            backgroundPosition: `${pan.x}px ${pan.y}px`
          }}
        >
          {/* Status badge */}
          <div
            className="absolute top-2 left-2 z-10 px-2 py-0.5 rounded text-[11px] border pointer-events-none"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            {streamConnected ? 'CRDT Live' : 'Local CRDT'} · {elements.length} elements
            {elements.length > 2000 ? ' (consider splitting into frames or a second board)' : ''}
          </div>

          {/* World transform layer */}
          <div
            className="absolute inset-0 origin-top-left"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            {/* SVG Layer for shapes and connectors */}
            <svg className="overflow-visible absolute top-0 left-0 w-1 h-1 pointer-events-none">
              <defs>
                <marker
                  id="canvas-arrow"
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
                </marker>
              </defs>
              {elements
                .filter((el) => el.kind === 'connector')
                .map((el) => (
                  <line
                    key={el.id}
                    x1={el.x}
                    y1={el.y}
                    x2={el.endX ?? el.x + el.w}
                    y2={el.endY ?? el.y + el.h}
                    stroke={selectedId === el.id ? '#6366f1' : el.stroke ?? '#64748b'}
                    strokeWidth={2.5}
                    markerEnd="url(#canvas-arrow)"
                    className="pointer-events-auto cursor-pointer"
                    onPointerDown={(ev) => {
                      ev.stopPropagation()
                      setSelectedId(el.id)
                    }}
                  />
                ))}
            </svg>

            {/* Interactive HTML/SVG elements */}
            {elements
              .filter((el) => el.kind !== 'connector')
              .map((el) => {
                const isSelected = selectedId === el.id
                const onElementPointerDown = (ev: PointerEvent<HTMLElement>) => {
                  ev.stopPropagation()
                  setSelectedId(el.id)
                  dragRef.current = {
                    kind: 'move',
                    startClientX: ev.clientX,
                    startClientY: ev.clientY,
                    origX: el.x,
                    origY: el.y,
                    elementId: el.id
                  }
                }

                if (el.kind === 'smart_card') {
                  const card = cardByElementId.get(el.id)
                  const isUnavailable = card ? !card.available : Boolean(el.refNodeId)
                  const titleText = isUnavailable
                    ? 'not available'
                    : card?.node?.title || card?.node?.key || el.text || 'Smart Card'
                  const badgeText = isUnavailable ? 'not available' : card?.label ?? el.cardLabel ?? 'document'

                  return (
                    <div
                      key={el.id}
                      data-testid={`smart-card-${el.id}`}
                      onPointerDown={onElementPointerDown}
                      onClick={(ev) => {
                        ev.stopPropagation()
                        if (card && card.available && card.node) {
                          openSmartCardNode(card)
                        }
                      }}
                      className="absolute rounded-[8px] border-2 p-2.5 shadow-sm cursor-pointer flex flex-col justify-between"
                      style={{
                        left: el.x,
                        top: el.y,
                        width: el.w,
                        height: el.h,
                        backgroundColor: isUnavailable ? '#334155' : 'var(--surface-1)',
                        borderColor: isSelected ? 'var(--accent)' : isUnavailable ? '#64748b' : '#4f46e5',
                        color: isUnavailable ? '#cbd5e1' : 'var(--text-primary)'
                      }}
                    >
                      <div className="flex items-center justify-between gap-1 text-[10px] uppercase tracking-wider font-semibold">
                        <span>{badgeText}</span>
                        {!isUnavailable && card?.node?.dkgRef && (
                          <span
                            title="Provenance confirmed"
                            className="w-2 h-2 rounded-full inline-block"
                            style={{ backgroundColor: 'var(--success)' }}
                          />
                        )}
                      </div>
                      <div className="text-xs font-semibold truncate">{titleText}</div>
                      {!isUnavailable && card?.node && (
                        <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          <span className="truncate">{card.node.key}</span>
                          <span className="px-1.5 py-0.2 rounded border" style={{ borderColor: 'var(--border)' }}>
                            {card.node.status}
                          </span>
                        </div>
                      )}
                    </div>
                  )
                }

                if (el.kind === 'frame') {
                  return (
                    <div
                      key={el.id}
                      onPointerDown={onElementPointerDown}
                      className="absolute rounded-[10px] border-2 border-dashed p-2 cursor-move"
                      style={{
                        left: el.x,
                        top: el.y,
                        width: el.w,
                        height: el.h,
                        borderColor: isSelected ? 'var(--accent)' : '#64748b',
                        backgroundColor: 'rgba(148, 163, 184, 0.08)'
                      }}
                    >
                      <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                        {el.text ?? 'Frame'}
                      </div>
                    </div>
                  )
                }

                if (el.kind === 'text') {
                  return (
                    <div
                      key={el.id}
                      onPointerDown={onElementPointerDown}
                      className="absolute px-2 py-1 text-sm font-medium cursor-move rounded"
                      style={{
                        left: el.x,
                        top: el.y,
                        minWidth: el.w,
                        outline: isSelected ? '2px solid var(--accent)' : 'none',
                        color: 'var(--text-primary)'
                      }}
                    >
                      {el.text ?? 'Text'}
                    </div>
                  )
                }

                const isEllipse = el.kind === 'ellipse'
                const isDiamond = el.kind === 'diamond'
                const isSticky = el.kind === 'sticky'

                return (
                  <div
                    key={el.id}
                    onPointerDown={onElementPointerDown}
                    className="absolute flex items-center justify-center p-2 text-xs font-medium cursor-move shadow-sm"
                    style={{
                      left: el.x,
                      top: el.y,
                      width: el.w,
                      height: el.h,
                      borderRadius: isEllipse ? '9999px' : isSticky ? '4px' : '8px',
                      transform: isDiamond ? 'rotate(45deg)' : undefined,
                      backgroundColor: el.fill ?? (isSticky ? '#fef08a' : '#e0f2fe'),
                      border: `2px solid ${isSelected ? '#6366f1' : el.stroke ?? '#0284c7'}`,
                      color: '#0f172a'
                    }}
                  >
                    <span style={{ transform: isDiamond ? 'rotate(-45deg)' : undefined }} className="text-center break-words">
                      {el.text ?? ''}
                    </span>
                  </div>
                )
              })}

            {/* Multi-user Awareness Cursors */}
            {Object.values(awareness).map((peer) => {
              if (!peer.state.cursor) return null
              const color = peer.state.color ?? '#10b981'
              return (
                <div
                  key={peer.clientId}
                  data-testid={`awareness-cursor-${peer.clientId}`}
                  className="absolute pointer-events-none z-20 flex items-center gap-1"
                  style={{ left: peer.state.cursor.x, top: peer.state.cursor.y }}
                >
                  <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: color }} />
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-medium text-white whitespace-nowrap"
                    style={{ backgroundColor: color }}
                  >
                    {peer.state.name ?? peer.displayName}
                  </span>
                </div>
              )
            })}
          </div>
        </div>

        {/* Snapshot History Panel */}
        {historyOpen && (
          <aside
            aria-label="Whiteboard snapshot history"
            className="w-72 border-l p-3 overflow-y-auto shrink-0 space-y-2"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider">Snapshot history</h2>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className="text-xs cursor-pointer"
                style={{ color: 'var(--text-secondary)' }}
              >
                Close
              </button>
            </div>
            <ul className="space-y-2">
              {snapshots.map((snap) => (
                <li
                  key={snap.id}
                  className="rounded-[8px] border p-2 text-xs space-y-1"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center justify-between font-medium">
                    <span>Revision #{snap.revision}</span>
                    <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      {snap.reason}
                    </span>
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {snap.elementCount} elements
                    {snap.restoredFromRevision ? ` · restored from #${snap.restoredFromRevision}` : ''}
                  </div>
                  {snap.revision !== activeBoard?.snapshotRevision && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRestoreSnapshot(snap.revision)}
                      className="mt-1 w-full py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      Restore #{snap.revision}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>

      {/* New Board Modal */}
      {newBoardOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}
          onClick={() => setNewBoardOpen(false)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Create whiteboard"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleCreateBoard(e)}
            className="w-full max-w-sm rounded-[12px] border p-4 space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-sm font-semibold">New whiteboard</h2>
            <input
              type="text"
              required
              value={newBoardTitle}
              onChange={(e) => setNewBoardTitle(e.target.value)}
              placeholder="Architecture & sprint map"
              className="w-full rounded-[6px] border px-3 py-1.5 text-sm"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewBoardOpen(false)}
                className="px-3 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Attach Smart Card Modal */}
      {attachModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}
          onClick={() => setAttachModalOpen(false)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Attach smart card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleAttachSmartCard(e)}
            className="w-full max-w-md rounded-[12px] border p-4 space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-sm font-semibold">Attach DKG Smart Card</h2>
            <div>
              <label className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                Workspace node
              </label>
              <select
                aria-label="Smart card target node"
                value={attachNodeId}
                onChange={(e) => {
                  const id = e.target.value
                  setAttachNodeId(id)
                  const found = props.nodes.find((n) => n.id === id)
                  if (found) setAttachLabel(cardLabelForNodeType(found.type))
                }}
                className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">Unlinked card</option>
                {props.nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    [{n.type}] {n.title || n.key}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                Card type
              </label>
              <select
                aria-label="Smart card label"
                value={attachLabel}
                onChange={(e) => setAttachLabel(e.target.value as SmartCardLabel)}
                className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                {SMART_CARD_LABELS.map((lbl) => (
                  <option key={lbl} value={lbl}>
                    {lbl}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setAttachModalOpen(false)}
                className="px-3 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Add card
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
