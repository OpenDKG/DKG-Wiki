// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type PointerEvent } from 'react'
import * as Y from 'yjs'
import {
  SMART_CARD_LABELS,
  type SmartCardLabel,
  type WhiteboardActivityEntry,
  type WhiteboardElement,
  type WhiteboardElementKind,
  type WhiteboardPoint
} from '@opendkg/shared'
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
import { WhiteboardActivityPanel } from '../components/whiteboard/WhiteboardActivityPanel'
import { WhiteboardSidekickDrawer } from '../components/whiteboard/WhiteboardSidekickDrawer'
import {
  MIRO_SHAPE_SWATCHES,
  MIRO_STICKY_SWATCHES,
  WHITEBOARD_TEMPLATES,
  type WhiteboardTemplate
} from '../components/whiteboard/WhiteboardTemplates'

interface WhiteboardViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  whiteboardId?: string
  token: string
  principalId: string
  principalName: string
  principalKind?: 'human' | 'agent' | 'system'
  nodes: NodeEnvelope[]
  onOpenDrawer: (node: NodeEnvelope, tab: DrawerTab) => void
  onNodesChanged: () => Promise<void>
}

type ToolMode = 'select' | 'pan' | WhiteboardElementKind
type ResizeDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const LOCAL_ORIGIN = 'local-user'
const REMOTE_ORIGIN = 'remote-sync'
const SNAP_THRESHOLD = 28

const PALETTE_COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#06b6d4', '#8b5cf6']

const RESIZE_HANDLES: { dir: ResizeDir; cursor: string; fx: number; fy: number }[] = [
  { dir: 'nw', cursor: 'nwse-resize', fx: 0, fy: 0 },
  { dir: 'n', cursor: 'ns-resize', fx: 0.5, fy: 0 },
  { dir: 'ne', cursor: 'nesw-resize', fx: 1, fy: 0 },
  { dir: 'e', cursor: 'ew-resize', fx: 1, fy: 0.5 },
  { dir: 'se', cursor: 'nwse-resize', fx: 1, fy: 1 },
  { dir: 's', cursor: 'ns-resize', fx: 0.5, fy: 1 },
  { dir: 'sw', cursor: 'nesw-resize', fx: 0, fy: 1 },
  { dir: 'w', cursor: 'ew-resize', fx: 0, fy: 0.5 }
]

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

function parsePoints(raw: unknown): WhiteboardPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const pts: WhiteboardPoint[] = []
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (typeof rec.x === 'number' && typeof rec.y === 'number') {
        pts.push({ x: rec.x, y: rec.y })
      }
    }
  }
  return pts.length > 0 ? pts : undefined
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
      strokeWidth: typeof raw.strokeWidth === 'number' ? raw.strokeWidth : undefined,
      points: parsePoints(raw.points),
      fromElementId: typeof raw.fromElementId === 'string' ? raw.fromElementId : null,
      toElementId: typeof raw.toElementId === 'string' ? raw.toElementId : null,
      endX: typeof raw.endX === 'number' ? raw.endX : undefined,
      endY: typeof raw.endY === 'number' ? raw.endY : undefined,
      groupId: typeof raw.groupId === 'string' ? raw.groupId : null,
      cardId: typeof raw.cardId === 'string' ? raw.cardId : null,
      refNodeId: typeof raw.refNodeId === 'string' ? raw.refNodeId : null,
      cardLabel: typeof raw.cardLabel === 'string' ? (raw.cardLabel as SmartCardLabel) : undefined,
      fontSize: raw.fontSize === 'sm' || raw.fontSize === 'md' || raw.fontSize === 'lg' ? raw.fontSize : undefined,
      locked: raw.locked === true ? true : undefined,
      createdBy: typeof raw.createdBy === 'string' ? raw.createdBy : undefined,
      createdByName: typeof raw.createdByName === 'string' ? raw.createdByName : undefined,
      createdByKind:
        raw.createdByKind === 'human' || raw.createdByKind === 'agent' || raw.createdByKind === 'system'
          ? raw.createdByKind
          : undefined,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
      updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : undefined,
      updatedByName: typeof raw.updatedByName === 'string' ? raw.updatedByName : undefined,
      updatedByKind:
        raw.updatedByKind === 'human' || raw.updatedByKind === 'agent' || raw.updatedByKind === 'system'
          ? raw.updatedByKind
          : undefined,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined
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

function readBoardActivity(doc: Y.Doc): WhiteboardActivityEntry[] {
  const arr = doc.getArray<WhiteboardActivityEntry>('activity')
  return arr.toArray().slice(-80).reverse()
}

function getElementBBox(el: WhiteboardElement): { minX: number; minY: number; maxX: number; maxY: number } {
  if (el.kind === 'connector') {
    const x2 = el.endX ?? el.x + el.w
    const y2 = el.endY ?? el.y + el.h
    return {
      minX: Math.min(el.x, x2),
      minY: Math.min(el.y, y2),
      maxX: Math.max(el.x, x2),
      maxY: Math.max(el.y, y2)
    }
  }
  return { minX: el.x, minY: el.y, maxX: el.x + el.w, maxY: el.y + el.h }
}

function shapeAnchors(el: { x: number; y: number; w: number; h: number }): WhiteboardPoint[] {
  return [
    { x: el.x + el.w / 2, y: el.y },
    { x: el.x + el.w, y: el.y + el.h / 2 },
    { x: el.x + el.w / 2, y: el.y + el.h },
    { x: el.x, y: el.y + el.h / 2 }
  ]
}

function nearestAnchorOnShape(el: { x: number; y: number; w: number; h: number }, refPt: WhiteboardPoint): WhiteboardPoint {
  const anchors = shapeAnchors(el)
  let best = anchors[0]!
  let bestDist = Number.POSITIVE_INFINITY
  for (const pt of anchors) {
    const d = Math.hypot(pt.x - refPt.x, pt.y - refPt.y)
    if (d < bestDist) {
      bestDist = d
      best = pt
    }
  }
  return { x: Math.round(best.x), y: Math.round(best.y) }
}

function findSnapAnchor(
  worldPt: WhiteboardPoint,
  elements: WhiteboardElement[],
  excludeIds?: Set<string>
): { elementId: string; x: number; y: number } | null {
  let best: { elementId: string; x: number; y: number; dist: number } | null = null
  for (const el of elements) {
    if (el.kind === 'connector' || el.kind === 'freehand') continue
    if (excludeIds?.has(el.id)) continue
    for (const anchor of shapeAnchors(el)) {
      const d = Math.hypot(anchor.x - worldPt.x, anchor.y - worldPt.y)
      if (d <= SNAP_THRESHOLD && (!best || d < best.dist)) {
        best = { elementId: el.id, x: Math.round(anchor.x), y: Math.round(anchor.y), dist: d }
      }
    }
  }
  return best ? { elementId: best.elementId, x: best.x, y: best.y } : null
}

function recomputeAttachedConnectors(
  elementsMap: Y.Map<Record<string, unknown>>,
  changedShapeIds: Set<string>,
  skipConnectorIds?: Set<string>
): void {
  if (changedShapeIds.size === 0) return
  for (const [id, raw] of elementsMap.entries()) {
    if (!raw || raw.kind !== 'connector' || skipConnectorIds?.has(id)) continue
    const fromId = typeof raw.fromElementId === 'string' ? raw.fromElementId : null
    const toId = typeof raw.toElementId === 'string' ? raw.toElementId : null
    if (!((fromId && changedShapeIds.has(fromId)) || (toId && changedShapeIds.has(toId)))) {
      continue
    }
    const updated: Record<string, unknown> = { ...raw }
    const fromRaw = fromId ? elementsMap.get(fromId) : undefined
    const toRaw = toId ? elementsMap.get(toId) : undefined
    const curX2 = Number(raw.endX ?? Number(raw.x ?? 0) + Number(raw.w ?? 0))
    const curY2 = Number(raw.endY ?? Number(raw.y ?? 0) + Number(raw.h ?? 0))
    const curX1 = Number(raw.x ?? 0)
    const curY1 = Number(raw.y ?? 0)

    const targetRefForFrom = toRaw
      ? { x: Number(toRaw.x ?? 0) + Number(toRaw.w ?? 0) / 2, y: Number(toRaw.y ?? 0) + Number(toRaw.h ?? 0) / 2 }
      : { x: curX2, y: curY2 }
    const nextStart =
      fromRaw && fromId && changedShapeIds.has(fromId)
        ? nearestAnchorOnShape(
            { x: Number(fromRaw.x ?? 0), y: Number(fromRaw.y ?? 0), w: Number(fromRaw.w ?? 0), h: Number(fromRaw.h ?? 0) },
            targetRefForFrom
          )
        : { x: curX1, y: curY1 }

    const sourceRefForTo = fromRaw
      ? { x: Number(fromRaw.x ?? 0) + Number(fromRaw.w ?? 0) / 2, y: Number(fromRaw.y ?? 0) + Number(fromRaw.h ?? 0) / 2 }
      : nextStart
    const nextEnd =
      toRaw && toId && changedShapeIds.has(toId)
        ? nearestAnchorOnShape(
            { x: Number(toRaw.x ?? 0), y: Number(toRaw.y ?? 0), w: Number(toRaw.w ?? 0), h: Number(toRaw.h ?? 0) },
            sourceRefForTo
          )
        : { x: curX2, y: curY2 }

    updated.x = nextStart.x
    updated.y = nextStart.y
    updated.endX = nextEnd.x
    updated.endY = nextEnd.y
    elementsMap.set(id, updated)
  }
}

export function WhiteboardView(props: WhiteboardViewProps) {
  const [boards, setBoards] = useState<WhiteboardRow[]>([])
  const [activeBoard, setActiveBoard] = useState<WhiteboardRow | null>(null)
  const [cards, setCards] = useState<ResolvedWhiteboardCard[]>([])
  const [snapshots, setSnapshots] = useState<WhiteboardSnapshotRow[]>([])
  const [elements, setElements] = useState<WhiteboardElement[]>([])
  const [activityLog, setActivityLog] = useState<WhiteboardActivityEntry[]>([])

  const [tool, setTool] = useState<ToolMode>('select')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const [spacePanning, setSpacePanning] = useState(false)
  const [showAuthors, setShowAuthors] = useState(true)
  const [rightPanel, setRightPanel] = useState<'none' | 'history' | 'activity' | 'sidekick'>('none')
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })

  const principalKind = props.principalKind ?? 'human'
  const historyOpen = rightPanel === 'history'
  const setHistoryOpen = (updater: boolean | ((prev: boolean) => boolean)) => {
    setRightPanel((prev) => {
      const next = typeof updater === 'function' ? updater(prev === 'history') : updater
      return next ? 'history' : prev === 'history' ? 'none' : prev
    })
  }

  const [freehandDraft, setFreehandDraft] = useState<WhiteboardPoint[] | null>(null)
  const [connectorDraft, setConnectorDraft] = useState<{
    x1: number
    y1: number
    x2: number
    y2: number
    fromElementId: string | null
    toElementId: string | null
  } | null>(null)
  const [marqueeRect, setMarqueeRect] = useState<{ startX: number; startY: number; curX: number; curY: number } | null>(null)
  const [snapPreview, setSnapPreview] = useState<{ x: number; y: number; elementId: string } | null>(null)

  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [awareness, setAwareness] = useState<Record<string, WhiteboardAwarenessFrame>>({})
  const [streamConnected, setStreamConnected] = useState(false)
  const [attachModalOpen, setAttachModalOpen] = useState(false)
  const [attachNodeId, setAttachNodeId] = useState('')
  const [attachLabel, setAttachLabel] = useState<SmartCardLabel>('document')
  const [newBoardOpen, setNewBoardOpen] = useState(false)
  const [newBoardTitle, setNewBoardTitle] = useState('')
  const [lastExport, setLastExport] = useState<WhiteboardExportResponse | null>(null)

  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canvasRef = useRef<HTMLDivElement | null>(null)
  const docRef = useRef<Y.Doc | null>(null)
  const undoRef = useRef<Y.UndoManager | null>(null)
  const streamRef = useRef<WhiteboardStreamHandle | null>(null)
  const dragRef = useRef<{
    kind: 'pan' | 'move' | 'resize' | 'marquee' | 'freehand' | 'connector_create' | 'connector_end'
    startClientX: number
    startClientY: number
    startWorldX: number
    startWorldY: number
    curWorldX?: number
    curWorldY?: number
    origPanX?: number
    origPanY?: number
    origins?: Record<string, { x: number; y: number; endX?: number; endY?: number }>
    elementId?: string
    resizeDir?: ResizeDir
    origX?: number
    origY?: number
    origW?: number
    origH?: number
    points?: WhiteboardPoint[]
    fromElementId?: string | null
    toElementId?: string | null
    endpoint?: 'start' | 'end'
    moved?: boolean
  } | null>(null)
  const activeBoardIdRef = useRef<string | null>(null)
  const suppressClickIdRef = useRef<string | null>(null)

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectedId = selectedIds.length === 1 ? selectedIds[0]! : null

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
    setActivityLog(readBoardActivity(docRef.current))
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

      let cloudSaveTimer: number | undefined
      const isCloudHost =
        typeof window !== 'undefined' &&
        !['localhost', '127.0.0.1', '::1', ''].includes(window.location.hostname.toLowerCase())

      doc.on('update', (update: Uint8Array, origin: unknown) => {
        setElements(readSceneElements(doc))
        if (origin === LOCAL_ORIGIN || origin === undoManager) {
          const updateBase64 = bytesToBase64(update)
          const sent = streamRef.current?.sendUpdate(updateBase64) ?? false
          if (!sent && activeBoardIdRef.current === boardId) {
            if (isCloudHost) {
              // Batch rapid drags/typing into 1 full-state save every 3s to protect Cloudflare free-tier quota
              if (cloudSaveTimer !== undefined) window.clearTimeout(cloudSaveTimer)
              cloudSaveTimer = window.setTimeout(() => {
                cloudSaveTimer = undefined
                if (activeBoardIdRef.current !== boardId) return
                const fullStateB64 = bytesToBase64(Y.encodeStateAsUpdate(doc))
                void props.api.appendWhiteboardUpdate(boardId, fullStateB64).catch((err) => {
                  setError(formatErrorSentence(err))
                })
              }, 3_000)
            } else {
              void props.api.appendWhiteboardUpdate(boardId, updateBase64).catch((err) => {
                setError(formatErrorSentence(err))
              })
            }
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
      setSelectedIds([])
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

  const mutateDoc = useCallback(
    (
      fn: (elementsMap: Y.Map<Record<string, unknown>>, orderArray: Y.Array<string>) => void,
      activity?: Omit<WhiteboardActivityEntry, 'id' | 'principalId' | 'principalName' | 'principalKind' | 'timestamp'>
    ) => {
      const doc = docRef.current
      if (!doc) return
      const elementsMap = doc.getMap<Record<string, unknown>>('elements')
      const orderArray = doc.getArray<string>('order')
      const activityArray = doc.getArray<WhiteboardActivityEntry>('activity')
      doc.transact(() => {
        fn(elementsMap, orderArray)
        if (activity) {
          activityArray.push([
            {
              id: `act_${crypto.randomUUID().slice(0, 8)}`,
              ...activity,
              principalId: props.principalId,
              principalName: props.principalName,
              principalKind,
              timestamp: new Date().toISOString()
            }
          ])
        }
      }, LOCAL_ORIGIN)
      syncElementsFromDoc()
    },
    [syncElementsFromDoc, props.principalId, props.principalName, principalKind]
  )

  const createElementAt = useCallback(
    (
      kind: WhiteboardElementKind,
      worldX: number,
      worldY: number,
      opts?: {
        text?: string
        fill?: string
        stroke?: string
        cardId?: string
        refNodeId?: string | null
        cardLabel?: SmartCardLabel
        id?: string
        w?: number
        h?: number
        endX?: number
        endY?: number
        fromElementId?: string | null
        toElementId?: string | null
        points?: WhiteboardPoint[]
        strokeWidth?: number
        autoEdit?: boolean
      }
    ) => {
      const id = opts?.id ?? `el_${crypto.randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()
      const defaults: Record<WhiteboardElementKind, { w: number; h: number; text: string; fill: string; stroke: string }> = {
        sticky: { w: 180, h: 120, text: 'Sticky note', fill: '#fef08a', stroke: '#ca8a04' },
        text: { w: 180, h: 40, text: 'Text block', fill: 'transparent', stroke: 'transparent' },
        rect: { w: 170, h: 90, text: 'Box', fill: '#e0f2fe', stroke: '#0284c7' },
        ellipse: { w: 150, h: 90, text: 'Node', fill: '#dcfce7', stroke: '#16a34a' },
        diamond: { w: 150, h: 100, text: 'Decision', fill: '#fae8ff', stroke: '#a21caf' },
        connector: { w: 140, h: 0, text: '', fill: 'transparent', stroke: '#475569' },
        freehand: { w: 40, h: 40, text: '', fill: 'transparent', stroke: '#0f172a' },
        frame: { w: 380, h: 260, text: 'Group Frame', fill: '#f1f5f9', stroke: '#64748b' },
        smart_card: { w: 240, h: 112, text: opts?.text ?? 'Smart Card', fill: '#eef2ff', stroke: '#4f46e5' }
      }
      const d = defaults[kind]
      const element: Record<string, unknown> = {
        id,
        kind,
        x: Math.round(worldX),
        y: Math.round(worldY),
        w: Math.round(opts?.w ?? d.w),
        h: Math.round(opts?.h ?? d.h),
        text: opts?.text ?? d.text,
        fill: opts?.fill ?? d.fill,
        stroke: opts?.stroke ?? d.stroke,
        fontSize: 'md',
        createdBy: props.principalId,
        createdByName: props.principalName,
        createdByKind: principalKind,
        createdAt: now,
        updatedBy: props.principalId,
        updatedByName: props.principalName,
        updatedByKind: principalKind,
        updatedAt: now
      }
      if (kind === 'connector') {
        element.endX = Math.round(opts?.endX ?? worldX + 140)
        element.endY = Math.round(opts?.endY ?? worldY + 40)
        if (opts?.fromElementId !== undefined) element.fromElementId = opts.fromElementId
        if (opts?.toElementId !== undefined) element.toElementId = opts.toElementId
      }
      if (kind === 'freehand') {
        element.points = opts?.points ?? [{ x: 0, y: 0 }, { x: 20, y: 12 }]
        element.strokeWidth = opts?.strokeWidth ?? 2.5
      }
      if (opts?.cardId) element.cardId = opts.cardId
      if (opts?.refNodeId !== undefined) element.refNodeId = opts.refNodeId
      if (opts?.cardLabel) element.cardLabel = opts.cardLabel

      mutateDoc(
        (elementsMap, orderArray) => {
          elementsMap.set(id, element)
          orderArray.push([id])
        },
        {
          action: kind === 'smart_card' ? 'card_attached' : 'added',
          elementId: id,
          elementKind: kind,
          summary:
            kind === 'smart_card'
              ? `Pinned card "${String(element.text || 'Smart Card').slice(0, 48)}"`
              : `Added ${kind} "${String(element.text || kind).slice(0, 48)}"`
        }
      )
      setSelectedIds([id])
      if (opts?.autoEdit && kind !== 'connector' && kind !== 'freehand' && kind !== 'smart_card') {
        setEditingId(id)
        setEditingText(String(element.text ?? ''))
      }
      return id
    },
    [mutateDoc, props.principalId, props.principalName, principalKind]
  )

  const handleDeleteSelected = useCallback(async () => {
    if (selectedIds.length === 0 || !activeBoard) return
    const toDelete = elements.filter((el) => selectedSet.has(el.id))
    for (const el of toDelete) {
      if (el.kind === 'smart_card') {
        const card = cardByElementId.get(el.id)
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
    }
    const idSet = new Set(selectedIds)
    mutateDoc((elementsMap, orderArray) => {
      for (const id of idSet) elementsMap.delete(id)
      const arr = orderArray.toArray()
      for (let i = arr.length - 1; i >= 0; i -= 1) {
        if (idSet.has(arr[i]!)) orderArray.delete(i, 1)
      }
      // Clear stale snap references pointing at deleted shapes
      for (const [cid, raw] of elementsMap.entries()) {
        if (!raw || raw.kind !== 'connector') continue
        const fromId = typeof raw.fromElementId === 'string' ? raw.fromElementId : null
        const toId = typeof raw.toElementId === 'string' ? raw.toElementId : null
        if ((fromId && idSet.has(fromId)) || (toId && idSet.has(toId))) {
          elementsMap.set(cid, {
            ...raw,
            fromElementId: fromId && idSet.has(fromId) ? null : fromId,
            toElementId: toId && idSet.has(toId) ? null : toId
          })
        }
      }
    })
    setSelectedIds([])
  }, [selectedIds, selectedSet, activeBoard, elements, cardByElementId, props.api, mutateDoc])

  const handleDuplicateSelected = useCallback(() => {
    if (selectedIds.length === 0) return
    const clones: string[] = []
    mutateDoc((elementsMap, orderArray) => {
      for (const id of selectedIds) {
        const orig = elementsMap.get(id)
        if (!orig || orig.kind === 'smart_card') continue
        const cloneId = `el_${crypto.randomUUID().slice(0, 8)}`
        const clone: Record<string, unknown> = {
          ...orig,
          id: cloneId,
          x: Number(orig.x ?? 0) + 24,
          y: Number(orig.y ?? 0) + 24
        }
        if (typeof orig.endX === 'number') clone.endX = orig.endX + 24
        if (typeof orig.endY === 'number') clone.endY = orig.endY + 24
        elementsMap.set(cloneId, clone)
        orderArray.push([cloneId])
        clones.push(cloneId)
      }
    })
    if (clones.length > 0) setSelectedIds(clones)
  }, [selectedIds, mutateDoc])

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (ev.code === 'Space' && !ev.repeat) {
        ev.preventDefault()
        setSpacePanning(true)
        return
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') {
        ev.preventDefault()
        if (ev.shiftKey) undoRef.current?.redo()
        else undoRef.current?.undo()
        return
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') {
        ev.preventDefault()
        undoRef.current?.redo()
        return
      }
      if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedIds.length > 0) {
        ev.preventDefault()
        void handleDeleteSelected()
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'd' && selectedIds.length > 0) {
        ev.preventDefault()
        handleDuplicateSelected()
      } else if (ev.key === 'Escape') {
        setEditingId(null)
        setSelectedIds([])
        setTool('select')
        setSnapPreview(null)
        setMarqueeRect(null)
      } else if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        const key = ev.key.toLowerCase()
        const shortcutMap: Record<string, ToolMode> = {
          v: 'select',
          h: 'pan',
          n: 'sticky',
          t: 'text',
          r: 'rect',
          o: 'ellipse',
          d: 'diamond',
          c: 'connector',
          p: 'freehand',
          f: 'frame'
        }
        if (key === 'k') {
          ev.preventDefault()
          setRightPanel((prev) => (prev === 'sidekick' ? 'none' : 'sidekick'))
        } else if (shortcutMap[key]) {
          ev.preventDefault()
          setTool(shortcutMap[key]!)
        }
      }
    }
    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.code === 'Space') setSpacePanning(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [selectedIds.length, handleDeleteSelected, handleDuplicateSelected])

  const worldBounds = useMemo(() => {
    if (elements.length === 0) return { minX: 0, minY: 0, width: 900, height: 560 }
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const el of elements) {
      const bb = getElementBBox(el)
      minX = Math.min(minX, bb.minX)
      minY = Math.min(minY, bb.minY)
      maxX = Math.max(maxX, bb.maxX)
      maxY = Math.max(maxY, bb.maxY)
    }
    const pad = 60
    return {
      minX: minX - pad,
      minY: minY - pad,
      width: Math.max(400, maxX - minX + pad * 2),
      height: Math.max(260, maxY - minY + pad * 2)
    }
  }, [elements])

  const fitToScreen = useCallback(() => {
    const rect = canvasRef.current?.getBoundingClientRect()
    const vw = rect && rect.width > 50 ? rect.width : 900
    const vh = rect && rect.height > 50 ? rect.height : 560
    const nextZoom = Math.min(2, Math.max(0.25, Number(Math.min(vw / worldBounds.width, vh / worldBounds.height).toFixed(2))))
    const cx = worldBounds.minX + worldBounds.width / 2
    const cy = worldBounds.minY + worldBounds.height / 2
    setZoom(nextZoom)
    setPan({
      x: Math.round(vw / 2 - cx * nextZoom),
      y: Math.round(vh / 2 - cy * nextZoom)
    })
  }, [worldBounds])

  const handleCanvasPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const worldX = (e.clientX - rect.left - pan.x) / zoom
    const worldY = (e.clientY - rect.top - pan.y) / zoom

    if (tool === 'smart_card') {
      setAttachModalOpen(true)
      setTool('select')
      return
    }

    if (tool === 'freehand') {
      const startPt = { x: Math.round(worldX), y: Math.round(worldY) }
      setFreehandDraft([startPt])
      dragRef.current = {
        kind: 'freehand',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startWorldX: worldX,
        startWorldY: worldY,
        points: [startPt]
      }
      return
    }

    if (tool === 'connector') {
      const snappedStart = findSnapAnchor({ x: worldX, y: worldY }, elements)
      const x1 = snappedStart ? snappedStart.x : Math.round(worldX)
      const y1 = snappedStart ? snappedStart.y : Math.round(worldY)
      const draft = {
        x1,
        y1,
        x2: x1 + 140,
        y2: y1 + 40,
        fromElementId: snappedStart?.elementId ?? null,
        toElementId: null as string | null
      }
      setConnectorDraft(draft)
      setSnapPreview(snappedStart)
      dragRef.current = {
        kind: 'connector_create',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startWorldX: x1,
        startWorldY: y1,
        curWorldX: x1 + 140,
        curWorldY: y1 + 40,
        fromElementId: snappedStart?.elementId ?? null,
        toElementId: null,
        moved: false
      }
      return
    }

    if (tool === 'pan' || spacePanning || e.button === 1 || e.altKey) {
      dragRef.current = {
        kind: 'pan',
        startClientX: e.clientX,
        startClientY: e.clientY,
        startWorldX: worldX,
        startWorldY: worldY,
        origPanX: pan.x,
        origPanY: pan.y
      }
      return
    }

    if (tool !== 'select') {
      createElementAt(tool, worldX, worldY)
      setTool('select')
      return
    }

    // Marquee selection on empty canvas in Select mode
    if (!e.shiftKey) setSelectedIds([])
    setMarqueeRect({ startX: worldX, startY: worldY, curX: worldX, curY: worldY })
    dragRef.current = {
      kind: 'marquee',
      startClientX: e.clientX,
      startClientY: e.clientY,
      startWorldX: worldX,
      startWorldY: worldY,
      curWorldX: worldX,
      curWorldY: worldY,
      moved: false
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
      selection: selectedIds
    })

    const drag = dragRef.current
    if (!drag) return
    const dx = e.clientX - drag.startClientX
    const dy = e.clientY - drag.startClientY
    if (Math.hypot(dx, dy) > 4) drag.moved = true

    if (drag.kind === 'pan') {
      setPan({ x: (drag.origPanX ?? 0) + dx, y: (drag.origPanY ?? 0) + dy })
      return
    }

    if (drag.kind === 'marquee') {
      drag.curWorldX = worldX
      drag.curWorldY = worldY
      setMarqueeRect({ startX: drag.startWorldX, startY: drag.startWorldY, curX: worldX, curY: worldY })
      return
    }

    if (drag.kind === 'freehand' && drag.points) {
      const last = drag.points[drag.points.length - 1]
      if (!last || Math.hypot(worldX - last.x, worldY - last.y) >= 3) {
        drag.points.push({ x: worldX, y: worldY })
        setFreehandDraft([...drag.points])
      }
      return
    }

    if (drag.kind === 'connector_create') {
      const snappedEnd = findSnapAnchor({ x: worldX, y: worldY }, elements)
      const x2 = snappedEnd ? snappedEnd.x : worldX
      const y2 = snappedEnd ? snappedEnd.y : worldY
      drag.curWorldX = x2
      drag.curWorldY = y2
      drag.toElementId = snappedEnd?.elementId ?? null
      setSnapPreview(snappedEnd)
      setConnectorDraft({
        x1: drag.startWorldX,
        y1: drag.startWorldY,
        x2,
        y2,
        fromElementId: drag.fromElementId ?? null,
        toElementId: drag.toElementId
      })
      return
    }

    if (drag.kind === 'connector_end' && drag.elementId && drag.endpoint) {
      const exclude = new Set([drag.elementId])
      const snapped = findSnapAnchor({ x: worldX, y: worldY }, elements, exclude)
      const nextX = snapped ? snapped.x : worldX
      const nextY = snapped ? snapped.y : worldY
      setSnapPreview(snapped)
      mutateDoc((elementsMap) => {
        const current = elementsMap.get(drag.elementId!)
        if (!current) return
        if (drag.endpoint === 'start') {
          elementsMap.set(drag.elementId!, {
            ...current,
            x: nextX,
            y: nextY,
            fromElementId: snapped?.elementId ?? null
          })
        } else {
          elementsMap.set(drag.elementId!, {
            ...current,
            endX: nextX,
            endY: nextY,
            toElementId: snapped?.elementId ?? null
          })
        }
      })
      return
    }

    if (drag.kind === 'move' && drag.origins) {
      const worldDx = Math.round(dx / zoom)
      const worldDy = Math.round(dy / zoom)
      if (drag.moved && drag.elementId) {
        suppressClickIdRef.current = drag.elementId
      }
      const movedEntries = Object.entries(drag.origins)
      const movedSet = new Set(Object.keys(drag.origins))
      mutateDoc((elementsMap) => {
        const changedShapes = new Set<string>()
        for (const [id, orig] of movedEntries) {
          const current = elementsMap.get(id)
          if (!current) continue
          const updated: Record<string, unknown> = {
            ...current,
            x: orig.x + worldDx,
            y: orig.y + worldDy
          }
          if (current.kind === 'connector' && typeof orig.endX === 'number' && typeof orig.endY === 'number') {
            updated.endX = orig.endX + worldDx
            updated.endY = orig.endY + worldDy
            const prevFrom = typeof current.fromElementId === 'string' ? current.fromElementId : null
            const prevTo = typeof current.toElementId === 'string' ? current.toElementId : null
            updated.fromElementId = prevFrom && movedSet.has(prevFrom) ? prevFrom : null
            updated.toElementId = prevTo && movedSet.has(prevTo) ? prevTo : null
          } else {
            changedShapes.add(id)
          }
          elementsMap.set(id, updated)
        }
        recomputeAttachedConnectors(elementsMap, changedShapes, movedSet)
      })
      return
    }

    if (drag.kind === 'resize' && drag.elementId && drag.resizeDir) {
      const worldDx = Math.round(dx / zoom)
      const worldDy = Math.round(dy / zoom)
      const origX = drag.origX ?? 0
      const origY = drag.origY ?? 0
      const origW = drag.origW ?? 160
      const origH = drag.origH ?? 80
      let nextX = origX
      let nextY = origY
      let nextW = origW
      let nextH = origH
      const minW = 40
      const minH = 32
      const dir = drag.resizeDir

      if (dir.includes('e')) nextW = Math.max(minW, origW + worldDx)
      if (dir.includes('s')) nextH = Math.max(minH, origH + worldDy)
      if (dir.includes('w')) {
        const maxShift = origW - minW
        const shift = Math.min(worldDx, maxShift)
        nextX = origX + shift
        nextW = origW - shift
      }
      if (dir.includes('n')) {
        const maxShift = origH - minH
        const shift = Math.min(worldDy, maxShift)
        nextY = origY + shift
        nextH = origH - shift
      }

      mutateDoc((elementsMap) => {
        const current = elementsMap.get(drag.elementId!)
        if (!current) return
        elementsMap.set(drag.elementId!, { ...current, x: nextX, y: nextY, w: nextW, h: nextH })
        recomputeAttachedConnectors(elementsMap, new Set([drag.elementId!]))
      })
    }
  }

  const handleCanvasPointerUp = () => {
    const drag = dragRef.current
    dragRef.current = null
    setSnapPreview(null)

    if (!drag) return

    if (drag.kind === 'marquee') {
      const curX = drag.curWorldX ?? marqueeRect?.curX ?? drag.startWorldX
      const curY = drag.curWorldY ?? marqueeRect?.curY ?? drag.startWorldY
      setMarqueeRect(null)
      if (drag.moved) {
        const minX = Math.min(drag.startWorldX, curX)
        const maxX = Math.max(drag.startWorldX, curX)
        const minY = Math.min(drag.startWorldY, curY)
        const maxY = Math.max(drag.startWorldY, curY)
        const hits = elements
          .filter((el) => {
            const bb = getElementBBox(el)
            return !(bb.maxX < minX || bb.minX > maxX || bb.maxY < minY || bb.minY > maxY)
          })
          .map((el) => el.id)
        setSelectedIds(hits)
      }
      return
    }

    if (drag.kind === 'freehand' && drag.points) {
      const rawPts = drag.points
      setFreehandDraft(null)
      let minX = Number.POSITIVE_INFINITY
      let minY = Number.POSITIVE_INFINITY
      let maxX = Number.NEGATIVE_INFINITY
      let maxY = Number.NEGATIVE_INFINITY
      for (const pt of rawPts) {
        minX = Math.min(minX, pt.x)
        minY = Math.min(minY, pt.y)
        maxX = Math.max(maxX, pt.x)
        maxY = Math.max(maxY, pt.y)
      }
      const relPts =
        rawPts.length > 1
          ? rawPts.map((pt) => ({ x: Math.round(pt.x - minX), y: Math.round(pt.y - minY) }))
          : [{ x: 0, y: 0 }, { x: 16, y: 12 }]
      createElementAt('freehand', minX, minY, {
        w: Math.max(16, maxX - minX),
        h: Math.max(12, maxY - minY),
        points: relPts,
        strokeWidth: 2.5
      })
      setTool('select')
      return
    }

    if (drag.kind === 'connector_create') {
      const draft = connectorDraft
      setConnectorDraft(null)
      const x1 = draft?.x1 ?? drag.startWorldX
      const y1 = draft?.y1 ?? drag.startWorldY
      const curX = drag.curWorldX ?? draft?.x2 ?? x1 + 140
      const curY = drag.curWorldY ?? draft?.y2 ?? y1 + 40
      const x2 = drag.moved ? curX : x1 + 140
      const y2 = drag.moved ? curY : y1 + 40
      createElementAt('connector', x1, y1, {
        w: Math.max(20, Math.abs(x2 - x1)),
        h: Math.max(20, Math.abs(y2 - y1)),
        endX: x2,
        endY: y2,
        fromElementId: draft?.fromElementId ?? drag.fromElementId ?? null,
        toElementId: drag.moved ? drag.toElementId ?? null : null
      })
      setTool('select')
    }
  }

  const selectedElement = useMemo(
    () => (selectedId ? elements.find((el) => el.id === selectedId) ?? null : null),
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

  const startInlineEdit = (el: WhiteboardElement) => {
    if (el.locked || el.kind === 'smart_card' || el.kind === 'connector' || el.kind === 'freehand') return
    setEditingId(el.id)
    setEditingText(el.text ?? '')
  }

  const commitInlineEdit = () => {
    if (!editingId) return
    const targetId = editingId
    const nextText = editingText
    setEditingId(null)
    const now = new Date().toISOString()
    mutateDoc(
      (elementsMap) => {
        const cur = elementsMap.get(targetId)
        if (!cur) return
        elementsMap.set(targetId, {
          ...cur,
          text: nextText,
          updatedBy: props.principalId,
          updatedByName: props.principalName,
          updatedByKind: principalKind,
          updatedAt: now
        })
      },
      {
        action: 'edited',
        elementId: targetId,
        summary: `Edited text: "${nextText.trim().slice(0, 48) || '(empty)'}"`
      }
    )
  }

  const updateSelectedStyle = (patch: { fill?: string; stroke?: string; fontSize?: 'sm' | 'md' | 'lg' }) => {
    if (selectedIds.length === 0) return
    const now = new Date().toISOString()
    mutateDoc(
      (elementsMap) => {
        for (const id of selectedIds) {
          const cur = elementsMap.get(id)
          if (!cur || cur.locked === true) continue
          elementsMap.set(id, {
            ...cur,
            ...patch,
            updatedBy: props.principalId,
            updatedByName: props.principalName,
            updatedByKind: principalKind,
            updatedAt: now
          })
        }
      },
      {
        action: 'styled',
        elementId: selectedIds[0],
        summary: `Updated style on ${selectedIds.length} element${selectedIds.length > 1 ? 's' : ''}`
      }
    )
  }

  const reorderSelected = (direction: 'front' | 'back') => {
    if (selectedIds.length === 0) return
    const idSet = new Set(selectedIds)
    mutateDoc((_elementsMap, orderArray) => {
      const current = orderArray.toArray()
      const rest = current.filter((id) => !idSet.has(id))
      const picked = current.filter((id) => idSet.has(id))
      const next = direction === 'front' ? [...rest, ...picked] : [...picked, ...rest]
      orderArray.delete(0, orderArray.length)
      orderArray.push(next)
    })
  }

  const toggleSelectedLock = () => {
    if (!selectedElement) return
    const nextLocked = !selectedElement.locked
    const now = new Date().toISOString()
    mutateDoc((elementsMap) => {
      const cur = elementsMap.get(selectedElement.id)
      if (!cur) return
      elementsMap.set(selectedElement.id, {
        ...cur,
        locked: nextLocked,
        updatedBy: props.principalId,
        updatedByName: props.principalName,
        updatedByKind: principalKind,
        updatedAt: now
      })
    })
  }

  const applyTemplate = (template: WhiteboardTemplate) => {
    const idMap = new Map<string, string>()
    const now = new Date().toISOString()
    mutateDoc(
      (elementsMap, orderArray) => {
        for (const spec of template.elements) {
          if (spec.kind === 'connector') continue
          const id = `el_${crypto.randomUUID().slice(0, 8)}`
          idMap.set(spec.localKey, id)
          elementsMap.set(id, {
            id,
            kind: spec.kind,
            x: spec.x,
            y: spec.y,
            w: spec.w,
            h: spec.h,
            text: spec.text,
            fill: spec.fill ?? '#fef08a',
            stroke: spec.stroke ?? '#ca8a04',
            fontSize: 'md',
            createdBy: props.principalId,
            createdByName: props.principalName,
            createdByKind: principalKind,
            createdAt: now,
            updatedBy: props.principalId,
            updatedByName: props.principalName,
            updatedByKind: principalKind,
            updatedAt: now
          })
          orderArray.push([id])
        }
        for (const spec of template.elements) {
          if (spec.kind !== 'connector') continue
          const id = `el_${crypto.randomUUID().slice(0, 8)}`
          const fromId = spec.fromKey ? idMap.get(spec.fromKey) ?? null : null
          const toId = spec.toKey ? idMap.get(spec.toKey) ?? null : null
          elementsMap.set(id, {
            id,
            kind: 'connector',
            x: spec.x,
            y: spec.y,
            w: spec.w,
            h: spec.h,
            endX: spec.x + spec.w,
            endY: spec.y + spec.h,
            fromElementId: fromId,
            toElementId: toId,
            stroke: '#475569',
            createdBy: props.principalId,
            createdByName: props.principalName,
            createdByKind: principalKind,
            createdAt: now,
            updatedBy: props.principalId,
            updatedByName: props.principalName,
            updatedByKind: principalKind,
            updatedAt: now
          })
          orderArray.push([id])
        }
        if (idMap.size > 0) {
          recomputeAttachedConnectors(elementsMap, new Set(idMap.values()))
        }
      },
      {
        action: 'template',
        summary: `Applied template "${template.name}"`
      }
    )
    setActionNotice(`Applied template: ${template.name}`)
  }

  const attachNodeAtPosition = async (node: NodeEnvelope, worldX?: number, worldY?: number) => {
    if (!activeBoard) return
    setBusy(true)
    setError(null)
    try {
      const elementId = `el_${crypto.randomUUID().slice(0, 8)}`
      const x = Math.round(worldX ?? (-pan.x + 260) / zoom + (elements.length % 5) * 32)
      const y = Math.round(worldY ?? (-pan.y + 140) / zoom + (elements.length % 4) * 32)
      const label = cardLabelForNodeType(node.type)
      const card = await props.api.upsertWhiteboardCard(activeBoard.id, {
        elementId,
        refNodeId: node.id,
        label,
        x,
        y,
        w: 248,
        h: 118
      })
      setCards((prev) => [...prev.filter((c) => c.id !== card.id), card])
      createElementAt('smart_card', x, y, {
        id: elementId,
        w: 248,
        h: 118,
        cardId: card.id,
        refNodeId: card.refNodeId,
        cardLabel: label,
        text: node.title || node.key
      })
      setActionNotice(`Pinned "${node.title || node.key}" onto the board.`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCanvasDrop = (ev: DragEvent<HTMLDivElement>) => {
    ev.preventDefault()
    const nodeId = ev.dataTransfer.getData('application/x-opendkg-node-id')
    if (!nodeId) return
    const target = props.nodes.find((n) => n.id === nodeId)
    if (!target) return
    const rect = ev.currentTarget.getBoundingClientRect()
    const worldX = (ev.clientX - rect.left - pan.x) / zoom - 120
    const worldY = (ev.clientY - rect.top - pan.y) / zoom - 55
    void attachNodeAtPosition(target, worldX, worldY)
  }

  const convertSelectedToNode = async (targetType: 'task' | 'page') => {
    if (!selectedElement || !props.projectId) return
    const text = (selectedElement.text ?? '').trim()
    if (!text) return
    setBusy(true)
    setError(null)
    try {
      const slug = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 36) || 'item'
      const created =
        targetType === 'task'
          ? await props.api.createTask({
              workspaceId: props.workspaceId,
              projectId: props.projectId,
              moduleId: props.moduleId,
              title: text.slice(0, 120),
              acceptanceCriteria: ['Created from Whiteboard sticky']
            })
          : await props.api.createNode({
              workspaceId: props.workspaceId,
              projectId: props.projectId,
              moduleId: props.moduleId,
              type: 'page',
              key: `wb/${slug}-${Date.now().toString(36).slice(-4)}`,
              title: text.slice(0, 120),
              body: `# ${text}\n\nCreated from Whiteboard "${activeBoard?.title ?? 'Board'}".`,
              status: 'draft'
            })
      await props.onNodesChanged()
      setActionNotice(`Created ${targetType}: "${created.title}"`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const sendSelectedToSidekick = async () => {
    if (!selectedElement) return
    const text = (selectedElement.text ?? '').trim()
    if (!text) return
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.pushToSidekick({
        workspaceId: props.workspaceId,
        mode: selectedElement.kind === 'sticky' ? 'sticky' : 'note',
        title: text.slice(0, 80),
        body: text,
        tags: ['from-whiteboard']
      })
      if (res.ok) setActionNotice(`Sent "${text.slice(0, 48)}" to DKG Sidekick.`)
      else setError(res.error ?? 'Could not reach DKG Sidekick.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const focusElementOnCanvas = (elementId: string) => {
    const el = elements.find((item) => item.id === elementId)
    if (!el) return
    const rect = canvasRef.current?.getBoundingClientRect()
    const vw = rect && rect.width > 50 ? rect.width : 900
    const vh = rect && rect.height > 50 ? rect.height : 560
    const cx = el.x + el.w / 2
    const cy = el.y + el.h / 2
    setPan({ x: Math.round(vw / 2 - cx * zoom), y: Math.round(vh / 2 - cy * zoom) })
    setSelectedIds([el.id])
  }

  const beginMoveDrag = (ev: PointerEvent<HTMLElement | SVGElement>, el: WhiteboardElement) => {
    ev.stopPropagation()
    if (editingId === el.id) return
    if (el.locked) {
      setSelectedIds([el.id])
      return
    }
    let nextSelected: string[]
    if (ev.shiftKey) {
      nextSelected = selectedSet.has(el.id) ? selectedIds.filter((id) => id !== el.id) : [...selectedIds, el.id]
      setSelectedIds(nextSelected)
    } else if (selectedSet.has(el.id) && selectedIds.length > 1) {
      nextSelected = selectedIds
    } else {
      nextSelected = [el.id]
      setSelectedIds(nextSelected)
    }

    const origins: Record<string, { x: number; y: number; endX?: number; endY?: number }> = {}
    for (const id of nextSelected) {
      const found = elements.find((item) => item.id === id)
      if (found) {
        origins[id] = { x: found.x, y: found.y, endX: found.endX, endY: found.endY }
      }
    }

    dragRef.current = {
      kind: 'move',
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      startWorldX: el.x,
      startWorldY: el.y,
      origins,
      elementId: el.id,
      moved: false
    }
  }

  if (loading && !activeBoard) {
    return (
      <div className="p-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
        Loading whiteboard…
      </div>
    )
  }

  // Minimap viewport transform
  const minimapW = 160
  const minimapH = 98
  const mmScale = Math.min(minimapW / worldBounds.width, minimapH / worldBounds.height)
  const mmOffsetX = (minimapW - worldBounds.width * mmScale) / 2
  const mmOffsetY = (minimapH - worldBounds.height * mmScale) / 2
  const vpRect = canvasRef.current?.getBoundingClientRect()
  const vpW = vpRect && vpRect.width > 50 ? vpRect.width : 900
  const vpH = vpRect && vpRect.height > 50 ? vpRect.height : 560
  const vpWorldX = -pan.x / zoom
  const vpWorldY = -pan.y / zoom
  const vpWorldW = vpW / zoom
  const vpWorldH = vpH / zoom

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden" data-testid="whiteboard-view">
      {/* Top Bar */}
      <div
        className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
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

          <div className="h-4 w-px mx-0.5" style={{ backgroundColor: 'var(--border)' }} />

          <button
            type="button"
            onClick={() => setRightPanel((p) => (p === 'sidekick' ? 'none' : 'sidekick'))}
            aria-pressed={rightPanel === 'sidekick'}
            className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
            style={{
              backgroundColor: rightPanel === 'sidekick' ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: rightPanel === 'sidekick' ? 'var(--accent)' : 'var(--border)',
              color: rightPanel === 'sidekick' ? '#fff' : 'var(--text-primary)'
            }}
          >
            Drop Notes &amp; Cards (K)
          </button>

          <button
            type="button"
            onClick={() => setRightPanel((p) => (p === 'activity' ? 'none' : 'activity'))}
            aria-pressed={rightPanel === 'activity'}
            className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              backgroundColor: rightPanel === 'activity' ? 'var(--accent)' : 'var(--surface-2)',
              borderColor: rightPanel === 'activity' ? 'var(--accent)' : 'var(--border)',
              color: rightPanel === 'activity' ? '#fff' : 'var(--text-primary)'
            }}
          >
            Activity ({activityLog.length})
          </button>

          <button
            type="button"
            onClick={() => setShowAuthors((v) => !v)}
            aria-pressed={showAuthors}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{
              backgroundColor: showAuthors ? 'rgba(99, 102, 241, 0.14)' : 'var(--surface-2)',
              borderColor: showAuthors ? 'var(--accent)' : 'var(--border)',
              color: showAuthors ? 'var(--accent)' : 'var(--text-secondary)'
            }}
          >
            Authors: {showAuthors ? 'On' : 'Off'}
          </button>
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

          <div className="h-4 w-px mx-0.5" style={{ backgroundColor: 'var(--border)' }} />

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
          <button
            type="button"
            aria-label="Fit to screen"
            onClick={fitToScreen}
            className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)' }}
          >
            Fit
          </button>

          <div className="h-4 w-px mx-0.5" style={{ backgroundColor: 'var(--border)' }} />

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

      {actionNotice && (
        <div
          className="px-3 py-1.5 text-xs border-b flex items-center justify-between gap-2"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-primary)' }}
        >
          <span>{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="text-[11px] underline cursor-pointer"
            style={{ color: 'var(--text-secondary)' }}
          >
            Dismiss
          </button>
        </div>
      )}

      {selectedIds.length > 0 && (
        <div
          className="px-3 py-1.5 border-b flex flex-wrap items-center gap-2 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
        >
          {selectedElement ? (
            <>
              <span className="font-mono uppercase" style={{ color: 'var(--text-secondary)' }}>
                {selectedElement.kind} ({Math.round(selectedElement.w)}×{Math.round(selectedElement.h)})
              </span>
              {selectedElement.createdByName && (
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] border"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)', color: 'var(--text-secondary)' }}
                >
                  {selectedElement.createdByKind === 'agent' ? 'Agent' : 'By'} {selectedElement.updatedByName ?? selectedElement.createdByName}
                </span>
              )}
              {selectedElement.kind !== 'smart_card' &&
                selectedElement.kind !== 'connector' &&
                selectedElement.kind !== 'freehand' && (
                  <>
                    <input
                      type="text"
                      aria-label="Selected element text"
                      value={selectedElement.text ?? ''}
                      onChange={(e) => {
                        const value = e.target.value
                        const now = new Date().toISOString()
                        mutateDoc((elementsMap) => {
                          const cur = elementsMap.get(selectedElement.id)
                          if (cur) {
                            elementsMap.set(selectedElement.id, {
                              ...cur,
                              text: value,
                              updatedBy: props.principalId,
                              updatedByName: props.principalName,
                              updatedByKind: principalKind,
                              updatedAt: now
                            })
                          }
                        })
                      }}
                      className="rounded-[6px] border px-2 py-0.5 text-xs min-w-[140px]"
                      style={{
                        backgroundColor: 'var(--surface-1)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-primary)'
                      }}
                    />
                    {/* Color swatches */}
                    {selectedElement.kind !== 'text' && (
                      <div className="flex items-center gap-1" aria-label="Color palette">
                        {(selectedElement.kind === 'sticky' ? MIRO_STICKY_SWATCHES : MIRO_SHAPE_SWATCHES).map((sw) => (
                          <button
                            key={sw.id}
                            type="button"
                            title={sw.label}
                            aria-label={`Color ${sw.label}`}
                            onClick={() => updateSelectedStyle({ fill: sw.fill, stroke: sw.stroke })}
                            className="w-4 h-4 rounded-full border cursor-pointer"
                            style={{
                              backgroundColor: sw.fill,
                              borderColor: selectedElement.fill === sw.fill ? '#6366f1' : sw.stroke,
                              boxShadow: selectedElement.fill === sw.fill ? '0 0 0 1.5px #6366f1' : undefined
                            }}
                          />
                        ))}
                      </div>
                    )}
                    {/* Font size */}
                    <div className="flex items-center gap-0.5">
                      {(['sm', 'md', 'lg'] as const).map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          onClick={() => updateSelectedStyle({ fontSize: sz })}
                          className="px-1.5 py-0.5 rounded border text-[10px] uppercase cursor-pointer"
                          style={{
                            borderColor: (selectedElement.fontSize ?? 'md') === sz ? 'var(--accent)' : 'var(--border)',
                            color: (selectedElement.fontSize ?? 'md') === sz ? 'var(--accent)' : 'var(--text-secondary)'
                          }}
                        >
                          {sz}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              <button
                type="button"
                onClick={() => reorderSelected('front')}
                className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Front
              </button>
              <button
                type="button"
                onClick={() => reorderSelected('back')}
                className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Back
              </button>
              <button
                type="button"
                onClick={toggleSelectedLock}
                className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                style={{
                  borderColor: selectedElement.locked ? 'var(--warning)' : 'var(--border)',
                  color: selectedElement.locked ? 'var(--warning)' : 'var(--text-secondary)'
                }}
              >
                {selectedElement.locked ? 'Unlock' : 'Lock'}
              </button>
              {(selectedElement.kind === 'sticky' || selectedElement.kind === 'rect' || selectedElement.kind === 'text') &&
                (selectedElement.text ?? '').trim().length > 0 && (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void convertSelectedToNode('task')}
                      className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      → Task
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void convertSelectedToNode('page')}
                      className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      → Wiki
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendSelectedToSidekick()}
                      title="Send this sticky/note directly to your floating DKG Sidekick desktop companion"
                      className="px-1.5 py-0.5 rounded-[6px] border text-[11px] cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      → Sidekick
                    </button>
                  </>
                )}
            </>
          ) : (
            <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>
              {selectedIds.length} selected
            </span>
          )}
          <button
            type="button"
            onClick={handleDuplicateSelected}
            className="px-2 py-0.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Duplicate
          </button>
          <button
            type="button"
            onClick={() => void handleDeleteSelected()}
            className="px-2 py-0.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
          >
            {selectedIds.length > 1 ? `Delete (${selectedIds.length})` : 'Delete element'}
          </button>
        </div>
      )}

      {/* Canvas + Optional Right Panel */}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        {/* Docked Left Vertical Tool Rail (never overlaps canvas cards) */}
        <div
          role="toolbar"
          aria-label="Whiteboard tools"
          onPointerDown={(e) => e.stopPropagation()}
          className="shrink-0 z-20 flex flex-col gap-1 p-2 border-r overflow-y-auto"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          {(
            [
              ['select', 'Select', 'V', '↖'],
              ['pan', 'Pan', 'H', '✋'],
              ['sticky', 'Sticky', 'N', '🗒'],
              ['text', 'Text', 'T', 'T'],
              ['rect', 'Rect', 'R', '▭'],
              ['ellipse', 'Ellipse', 'O', '◯'],
              ['diamond', 'Diamond', 'D', '◇'],
              ['connector', 'Connector', 'C', '↗'],
              ['freehand', 'Pen', 'P', '✎'],
              ['frame', 'Frame', 'F', '⊞'],
              ['smart_card', 'Smart Card', 'K', '⬡']
            ] as [ToolMode, string, string, string][]
          ).map(([mode, label, shortcut, glyph]) => {
            const active = tool === mode
            return (
              <button
                key={mode}
                type="button"
                title={`${label} (${shortcut})`}
                aria-label={label}
                aria-pressed={active}
                onClick={() => {
                  if (mode === 'smart_card') {
                    setAttachModalOpen(true)
                    setTool('select')
                  } else {
                    setTool(mode)
                  }
                }}
                className="group relative flex items-center justify-between gap-2 px-2 py-1.5 rounded-[8px] text-xs cursor-pointer transition-colors"
                style={{
                  backgroundColor: active ? 'var(--accent)' : 'transparent',
                  color: active ? '#fff' : 'var(--text-primary)'
                }}
              >
                <span className="flex items-center gap-1.5">
                  <span className="w-4 text-center text-xs leading-none" aria-hidden="true">
                    {glyph}
                  </span>
                  <span className="hidden xl:inline text-[11px] font-medium">{label}</span>
                </span>
                <span
                  className="hidden xl:inline text-[10px] font-mono opacity-70"
                  aria-hidden="true"
                >
                  {shortcut}
                </span>
              </button>
            )
          })}
        </div>

        <div
          ref={canvasRef}
          role="region"
          aria-label="Infinite whiteboard canvas"
          data-testid="whiteboard-canvas"
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onDoubleClick={(e) => {
            if (e.target !== e.currentTarget) return
            const rect = e.currentTarget.getBoundingClientRect()
            const worldX = (e.clientX - rect.left - pan.x) / zoom - 90
            const worldY = (e.clientY - rect.top - pan.y) / zoom - 60
            createElementAt('sticky', worldX, worldY, { text: '', autoEdit: true })
            setTool('select')
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('application/x-opendkg-node-id')) {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
            }
          }}
          onDrop={handleCanvasDrop}
          onWheel={(e) => {
            e.preventDefault()
            if (e.shiftKey) {
              setPan((p) => ({ x: p.x - e.deltaX * 0.8 - e.deltaY * 0.8, y: p.y }))
              return
            }
            const rect = e.currentTarget.getBoundingClientRect()
            const cursorX = e.clientX - rect.left
            const cursorY = e.clientY - rect.top
            const factor = e.deltaY > 0 ? 0.9 : 1.1
            setZoom((prevZoom) => {
              const nextZoom = Math.min(4, Math.max(0.15, Number((prevZoom * factor).toFixed(3))))
              const scaleRatio = nextZoom / prevZoom
              setPan((prevPan) => ({
                x: Math.round(cursorX - (cursorX - prevPan.x) * scaleRatio),
                y: Math.round(cursorY - (cursorY - prevPan.y) * scaleRatio)
              }))
              return nextZoom
            })
          }}
          className={`flex-1 relative overflow-hidden select-none ${
            tool === 'pan' || spacePanning ? 'cursor-grab' : tool === 'select' ? 'cursor-default' : 'cursor-crosshair'
          }`}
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
            {streamConnected ? 'CRDT Live' : 'Local CRDT'} · {elements.length} elements · Scroll to zoom · Hold Space to pan · Double-click canvas for sticky
            {selectedIds.length > 1 ? ` · ${selectedIds.length} selected` : ''}
            {elements.length > 2000 ? ' (consider splitting into frames or a second board)' : ''}
          </div>

          {/* Empty-board Starter Overlay */}
          {elements.length === 0 && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none p-6"
            >
              <div
                className="pointer-events-auto max-w-lg w-full rounded-[14px] border p-5 shadow-xl space-y-4"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
              >
                <div>
                  <h2 className="text-sm font-semibold">Start collaborating on this board</h2>
                  <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
                    Double-click anywhere to drop a sticky note, drag Sidekick captures onto the canvas, or launch a starter template. Every human and AI agent edit is attributed automatically.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => createElementAt('sticky', 220, 140, { text: '', autoEdit: true })}
                    className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    + New Sticky Note
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightPanel('sidekick')}
                    className="px-3 py-1.5 rounded-[6px] border text-xs font-medium cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
                  >
                    Drop Sidekick Notes &amp; Wiki Cards
                  </button>
                </div>
                <div className="space-y-1.5">
                  <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                    Starter Templates
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {WHITEBOARD_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => applyTemplate(tpl)}
                        className="text-left rounded-[8px] border p-2.5 space-y-1 cursor-pointer hover:opacity-90"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                      >
                        <div className="text-xs font-semibold leading-snug">{tpl.name}</div>
                        <div className="text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                          {tpl.description}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* World transform layer */}
          <div
            className="absolute inset-0 origin-top-left"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            {/* SVG Layer for connectors, freehand strokes, connector handles, snap rings, marquee */}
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
                .map((el) => {
                  const isSel = selectedSet.has(el.id)
                  const x2 = el.endX ?? el.x + el.w
                  const y2 = el.endY ?? el.y + el.h
                  return (
                    <g key={el.id}>
                      <line
                        x1={el.x}
                        y1={el.y}
                        x2={x2}
                        y2={y2}
                        stroke={isSel ? '#6366f1' : el.stroke ?? '#64748b'}
                        strokeWidth={isSel ? 3 : 2.5}
                        markerEnd="url(#canvas-arrow)"
                        className="pointer-events-auto cursor-pointer"
                        onPointerDown={(ev) => beginMoveDrag(ev, el)}
                      />
                      {selectedId === el.id && (
                        <>
                          <circle
                            data-testid="connector-handle-start"
                            cx={el.x}
                            cy={el.y}
                            r={5}
                            fill="#ffffff"
                            stroke="#6366f1"
                            strokeWidth={2}
                            className="pointer-events-auto cursor-grab"
                            onPointerDown={(ev) => {
                              ev.stopPropagation()
                              dragRef.current = {
                                kind: 'connector_end',
                                elementId: el.id,
                                endpoint: 'start',
                                startClientX: ev.clientX,
                                startClientY: ev.clientY,
                                startWorldX: el.x,
                                startWorldY: el.y
                              }
                            }}
                          />
                          <circle
                            data-testid="connector-handle-end"
                            cx={x2}
                            cy={y2}
                            r={5}
                            fill="#ffffff"
                            stroke="#6366f1"
                            strokeWidth={2}
                            className="pointer-events-auto cursor-grab"
                            onPointerDown={(ev) => {
                              ev.stopPropagation()
                              dragRef.current = {
                                kind: 'connector_end',
                                elementId: el.id,
                                endpoint: 'end',
                                startClientX: ev.clientX,
                                startClientY: ev.clientY,
                                startWorldX: x2,
                                startWorldY: y2
                              }
                            }}
                          />
                        </>
                      )}
                    </g>
                  )
                })}

              {connectorDraft && (
                <line
                  x1={connectorDraft.x1}
                  y1={connectorDraft.y1}
                  x2={connectorDraft.x2}
                  y2={connectorDraft.y2}
                  stroke="#6366f1"
                  strokeWidth={2.5}
                  strokeDasharray="4 3"
                  markerEnd="url(#canvas-arrow)"
                />
              )}

              {elements
                .filter((el) => el.kind === 'freehand')
                .map((el) => {
                  const pts = el.points && el.points.length > 0 ? el.points : [{ x: 0, y: 0 }, { x: el.w, y: el.h }]
                  const d = pts
                    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${el.x + pt.x} ${el.y + pt.y}`)
                    .join(' ')
                  const isSel = selectedSet.has(el.id)
                  return (
                    <path
                      key={el.id}
                      data-testid={`freehand-${el.id}`}
                      d={d}
                      fill="none"
                      stroke={isSel ? '#6366f1' : el.stroke ?? '#0f172a'}
                      strokeWidth={(el.strokeWidth ?? 2.5) + (isSel ? 1 : 0)}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="pointer-events-auto cursor-pointer"
                      onPointerDown={(ev) => beginMoveDrag(ev, el)}
                    />
                  )
                })}

              {freehandDraft && freehandDraft.length > 0 && (
                <path
                  d={freehandDraft.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ')}
                  fill="none"
                  stroke="#6366f1"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {snapPreview && (
                <circle
                  data-testid="snap-indicator"
                  cx={snapPreview.x}
                  cy={snapPreview.y}
                  r={7}
                  fill="rgba(99, 102, 241, 0.25)"
                  stroke="#6366f1"
                  strokeWidth={2}
                />
              )}
            </svg>

            {/* Interactive HTML Elements */}
            {elements
              .filter((el) => el.kind !== 'connector' && el.kind !== 'freehand')
              .map((el) => {
                const isSelected = selectedSet.has(el.id)
                const isSingleSelected = selectedId === el.id
                const onElementPointerDown = (ev: PointerEvent<HTMLElement>) => beginMoveDrag(ev, el)

                const resizeOverlay = isSingleSelected ? (
                  <>
                    {RESIZE_HANDLES.map((hDef) => (
                      <div
                        key={hDef.dir}
                        data-testid={`resize-handle-${hDef.dir}`}
                        onPointerDown={(ev) => {
                          ev.stopPropagation()
                          dragRef.current = {
                            kind: 'resize',
                            elementId: el.id,
                            resizeDir: hDef.dir,
                            startClientX: ev.clientX,
                            startClientY: ev.clientY,
                            startWorldX: el.x,
                            startWorldY: el.y,
                            origX: el.x,
                            origY: el.y,
                            origW: el.w,
                            origH: el.h
                          }
                        }}
                        className="absolute w-2.5 h-2.5 rounded-[2px] border z-20"
                        style={{
                          left: el.w * hDef.fx - 5,
                          top: el.h * hDef.fy - 5,
                          backgroundColor: '#ffffff',
                          borderColor: '#6366f1',
                          cursor: hDef.cursor
                        }}
                      />
                    ))}
                  </>
                ) : null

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
                        if (suppressClickIdRef.current === el.id) {
                          suppressClickIdRef.current = null
                          return
                        }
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
                      {resizeOverlay}
                    </div>
                  )
                }

                const authorLabel = el.updatedByName ?? el.createdByName
                const authorIsAgent = (el.updatedByKind ?? el.createdByKind) === 'agent'
                const authorBadge =
                  showAuthors && authorLabel ? (
                    <span
                      data-testid={`wb-author-${el.id}`}
                      className="absolute -bottom-2.5 right-1.5 px-1.5 py-0.2 rounded-full border text-[9px] font-medium pointer-events-none whitespace-nowrap shadow-xs"
                      style={{
                        backgroundColor: authorIsAgent ? '#312e81' : 'var(--surface-1)',
                        borderColor: authorIsAgent ? '#6366f1' : 'var(--border-strong)',
                        color: authorIsAgent ? '#e0e7ff' : 'var(--text-secondary)'
                      }}
                    >
                      {authorIsAgent ? 'Agent · ' : ''}
                      {authorLabel}
                    </span>
                  ) : null

                const fontSizePx = el.fontSize === 'lg' ? '15px' : el.fontSize === 'sm' ? '11px' : '13px'
                const isEditingThis = editingId === el.id

                if (el.kind === 'frame') {
                  return (
                    <div
                      key={el.id}
                      onPointerDown={onElementPointerDown}
                      onDoubleClick={(ev) => {
                        ev.stopPropagation()
                        startInlineEdit(el)
                      }}
                      className="absolute rounded-[10px] border-2 border-dashed p-2 cursor-move"
                      style={{
                        left: el.x,
                        top: el.y,
                        width: el.w,
                        height: el.h,
                        borderColor: isSelected ? 'var(--accent)' : el.stroke ?? '#64748b',
                        backgroundColor: 'rgba(148, 163, 184, 0.08)'
                      }}
                    >
                      {isEditingThis ? (
                        <input
                          autoFocus
                          type="text"
                          aria-label="Edit frame title"
                          value={editingText}
                          onChange={(e) => setEditingText(e.target.value)}
                          onBlur={commitInlineEdit}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') commitInlineEdit()
                            if (e.key === 'Escape') setEditingId(null)
                          }}
                          className="w-full bg-transparent text-xs font-semibold outline-none border-b"
                          style={{ borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
                        />
                      ) : (
                        <div className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                          {el.text ?? 'Frame'}
                        </div>
                      )}
                      {authorBadge}
                      {resizeOverlay}
                    </div>
                  )
                }

                if (el.kind === 'text') {
                  return (
                    <div
                      key={el.id}
                      onPointerDown={onElementPointerDown}
                      onDoubleClick={(ev) => {
                        ev.stopPropagation()
                        startInlineEdit(el)
                      }}
                      className="absolute px-2 py-1 font-medium cursor-move rounded"
                      style={{
                        left: el.x,
                        top: el.y,
                        width: el.w,
                        minHeight: el.h,
                        fontSize: fontSizePx,
                        outline: isSelected ? '2px solid var(--accent)' : 'none',
                        color: 'var(--text-primary)'
                      }}
                    >
                      {isEditingThis ? (
                        <textarea
                          autoFocus
                          aria-label="Edit text element"
                          value={editingText}
                          onChange={(e) => setEditingText(e.target.value)}
                          onBlur={commitInlineEdit}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault()
                              commitInlineEdit()
                            }
                            if (e.key === 'Escape') setEditingId(null)
                          }}
                          className="w-full h-full bg-transparent resize-none outline-none"
                          style={{ fontSize: fontSizePx, color: 'var(--text-primary)' }}
                        />
                      ) : (
                        <div className="whitespace-pre-wrap break-words">{el.text ?? 'Text'}</div>
                      )}
                      {authorBadge}
                      {resizeOverlay}
                    </div>
                  )
                }

                const isEllipse = el.kind === 'ellipse'
                const isDiamond = el.kind === 'diamond'
                const isSticky = el.kind === 'sticky'

                return (
                  <div
                    key={el.id}
                    data-testid={`wb-element-${el.id}`}
                    onPointerDown={onElementPointerDown}
                    onDoubleClick={(ev) => {
                      ev.stopPropagation()
                      startInlineEdit(el)
                    }}
                    className="absolute flex items-center justify-center p-2.5 font-medium cursor-move shadow-sm"
                    style={{
                      left: el.x,
                      top: el.y,
                      width: el.w,
                      height: el.h,
                      fontSize: fontSizePx,
                      borderRadius: isEllipse ? '9999px' : isSticky ? '4px' : '8px',
                      transform: isDiamond ? 'rotate(45deg)' : undefined,
                      backgroundColor: el.fill ?? (isSticky ? '#fef08a' : '#e0f2fe'),
                      border: `2px solid ${isSelected ? '#6366f1' : el.stroke ?? '#0284c7'}`,
                      color: '#0f172a'
                    }}
                  >
                    {isEditingThis ? (
                      <textarea
                        autoFocus
                        aria-label="Inline element editor"
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        onBlur={commitInlineEdit}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault()
                            commitInlineEdit()
                          }
                          if (e.key === 'Escape') setEditingId(null)
                        }}
                        style={{
                          transform: isDiamond ? 'rotate(-45deg)' : undefined,
                          fontSize: fontSizePx
                        }}
                        className="w-full h-full bg-transparent text-center resize-none outline-none text-[#0f172a]"
                      />
                    ) : (
                      <span
                        style={{ transform: isDiamond ? 'rotate(-45deg)' : undefined }}
                        className="text-center whitespace-pre-wrap break-words overflow-hidden"
                      >
                        {el.text || (isSticky ? 'Double-click to type…' : '')}
                      </span>
                    )}
                    {!isDiamond && authorBadge}
                    {resizeOverlay}
                  </div>
                )
              })}

            {/* Marquee selection rectangle */}
            {marqueeRect && (
              <div
                data-testid="selection-marquee"
                className="absolute pointer-events-none z-30 border"
                style={{
                  left: Math.min(marqueeRect.startX, marqueeRect.curX),
                  top: Math.min(marqueeRect.startY, marqueeRect.curY),
                  width: Math.abs(marqueeRect.curX - marqueeRect.startX),
                  height: Math.abs(marqueeRect.curY - marqueeRect.startY),
                  borderColor: 'var(--accent)',
                  backgroundColor: 'rgba(99, 102, 241, 0.14)'
                }}
              />
            )}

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

          {/* Interactive Minimap */}
          <div
            data-testid="whiteboard-minimap"
            onPointerDown={(ev) => {
              ev.stopPropagation()
              const rect = ev.currentTarget.getBoundingClientRect()
              const clickX = ev.clientX - rect.left
              const clickY = ev.clientY - rect.top
              const wx = (clickX - mmOffsetX) / mmScale + worldBounds.minX
              const wy = (clickY - mmOffsetY) / mmScale + worldBounds.minY
              setPan({
                x: Math.round(vpW / 2 - wx * zoom),
                y: Math.round(vpH / 2 - wy * zoom)
              })
            }}
            className="absolute bottom-3 right-3 z-20 rounded-[8px] border shadow-md overflow-hidden cursor-pointer"
            style={{
              width: minimapW,
              height: minimapH,
              backgroundColor: 'var(--surface-1)',
              borderColor: 'var(--border)',
              opacity: 0.94
            }}
            title="Whiteboard minimap (click to pan)"
          >
            <svg width={minimapW} height={minimapH}>
              {elements.map((el) => {
                const bb = getElementBBox(el)
                const mx = mmOffsetX + (bb.minX - worldBounds.minX) * mmScale
                const my = mmOffsetY + (bb.minY - worldBounds.minY) * mmScale
                const mw = Math.max(3, (bb.maxX - bb.minX) * mmScale)
                const mh = Math.max(2, (bb.maxY - bb.minY) * mmScale)
                return (
                  <rect
                    key={el.id}
                    x={mx}
                    y={my}
                    width={mw}
                    height={mh}
                    fill={selectedSet.has(el.id) ? 'var(--accent)' : 'var(--border-strong)'}
                    opacity={0.75}
                  />
                )
              })}
              <rect
                x={mmOffsetX + (vpWorldX - worldBounds.minX) * mmScale}
                y={mmOffsetY + (vpWorldY - worldBounds.minY) * mmScale}
                width={Math.max(8, vpWorldW * mmScale)}
                height={Math.max(8, vpWorldH * mmScale)}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={1.2}
              />
            </svg>
          </div>
        </div>

        {/* Sidekick & Workspace Drop Drawer */}
        {rightPanel === 'sidekick' && (
          <WhiteboardSidekickDrawer
            nodes={props.nodes}
            busy={busy}
            onAttachNode={(node) => void attachNodeAtPosition(node)}
            onClose={() => setRightPanel('none')}
          />
        )}

        {/* Board Activity & Authors Panel */}
        {rightPanel === 'activity' && (
          <WhiteboardActivityPanel
            entries={activityLog}
            showAuthors={showAuthors}
            onToggleShowAuthors={() => setShowAuthors((v) => !v)}
            onFocusElement={focusElementOnCanvas}
            onClose={() => setRightPanel('none')}
          />
        )}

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
