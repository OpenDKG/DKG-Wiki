// SPDX-License-Identifier: GPL-3.0-or-later
import type { SmartCardLabel } from './entity.js'

export type WhiteboardElementKind =
  | 'sticky'
  | 'text'
  | 'rect'
  | 'ellipse'
  | 'diamond'
  | 'connector'
  | 'frame'
  | 'smart_card'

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
  fromElementId?: string | null
  toElementId?: string | null
  endX?: number
  endY?: number
  groupId?: string | null
  cardId?: string | null
  refNodeId?: string | null
  cardLabel?: SmartCardLabel
  zIndex?: number
  createdBy?: string
  updatedAt?: string
}

export interface WhiteboardAwarenessUser {
  clientId: string
  principalId: string
  displayName: string
  color: string
  cursor: { x: number; y: number } | null
  selection: string[]
}
