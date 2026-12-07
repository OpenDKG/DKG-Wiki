// SPDX-License-Identifier: GPL-3.0-or-later
import type { SmartCardLabel } from './entity.js'

export type WhiteboardElementKind =
  | 'sticky'
  | 'text'
  | 'rect'
  | 'ellipse'
  | 'diamond'
  | 'connector'
  | 'freehand'
  | 'frame'
  | 'smart_card'

export interface WhiteboardPoint {
  x: number
  y: number
}

export interface WhiteboardElement {
  id: string
  kind: WhiteboardElementKind
  x: number
  y: number
  w: number
  h: number
  text?: string
  fill?: string
  stroke?: string
  strokeWidth?: number
  /** Points for `freehand` elements, stored as coordinates relative to `(x, y)`. */
  points?: WhiteboardPoint[]
  fromElementId?: string | null
  toElementId?: string | null
  endX?: number
  endY?: number
  groupId?: string | null
  cardId?: string | null
  refNodeId?: string | null
  cardLabel?: SmartCardLabel
  zIndex?: number
  fontSize?: 'sm' | 'md' | 'lg'
  locked?: boolean
  createdBy?: string
  createdByName?: string
  createdByKind?: 'human' | 'agent' | 'system'
  createdAt?: string
  updatedBy?: string
  updatedByName?: string
  updatedByKind?: 'human' | 'agent' | 'system'
  updatedAt?: string
}

export interface WhiteboardActivityEntry {
  id: string
  action: 'added' | 'edited' | 'moved' | 'styled' | 'deleted' | 'template' | 'card_attached'
  elementId?: string
  elementKind?: WhiteboardElementKind
  summary: string
  principalId: string
  principalName: string
  principalKind: 'human' | 'agent' | 'system'
  timestamp: string
}

export interface WhiteboardAwarenessUser {
  clientId: string
  principalId: string
  displayName: string
  color: string
  cursor: { x: number; y: number } | null
  selection: string[]
}
