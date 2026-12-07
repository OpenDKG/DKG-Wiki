// SPDX-License-Identifier: GPL-3.0-or-later
import type { WhiteboardElementKind } from '@opendkg/shared'

export interface ColorSwatch {
  id: string
  label: string
  fill: string
  stroke: string
}

export const MIRO_STICKY_SWATCHES: readonly ColorSwatch[] = [
  { id: 'yellow', label: 'Yellow', fill: '#fef08a', stroke: '#ca8a04' },
  { id: 'pink', label: 'Pink', fill: '#fbcfe8', stroke: '#db2777' },
  { id: 'mint', label: 'Mint', fill: '#bbf7d0', stroke: '#16a34a' },
  { id: 'sky', label: 'Sky', fill: '#bae6fd', stroke: '#0284c7' },
  { id: 'lavender', label: 'Lavender', fill: '#e9d5ff', stroke: '#9333ea' },
  { id: 'peach', label: 'Peach', fill: '#fed7aa', stroke: '#ea580c' }
]

export const MIRO_SHAPE_SWATCHES: readonly ColorSwatch[] = [
  { id: 'sky', label: 'Sky', fill: '#e0f2fe', stroke: '#0284c7' },
  { id: 'mint', label: 'Mint', fill: '#dcfce7', stroke: '#16a34a' },
  { id: 'purple', label: 'Purple', fill: '#fae8ff', stroke: '#a21caf' },
  { id: 'amber', label: 'Amber', fill: '#fef3c7', stroke: '#d97706' },
  { id: 'rose', label: 'Rose', fill: '#ffe4e6', stroke: '#e11d48' },
  { id: 'slate', label: 'Slate', fill: '#f1f5f9', stroke: '#475569' }
]

export interface TemplateElementSpec {
  localKey: string
  kind: WhiteboardElementKind
  x: number
  y: number
  w: number
  h: number
  text: string
  fill?: string
  stroke?: string
  fromKey?: string
  toKey?: string
}

export interface WhiteboardTemplate {
  id: string
  name: string
  description: string
  elements: readonly TemplateElementSpec[]
}

export const WHITEBOARD_TEMPLATES: readonly WhiteboardTemplate[] = [
  {
    id: 'sidekick-triage',
    name: 'Sidekick Brainstorm & Triage',
    description: 'Sort incoming captures into Ideas, Agent Review, and Actionable Tasks.',
    elements: [
      { localKey: 'f1', kind: 'frame', x: 40, y: 40, w: 280, h: 320, text: '1. Incoming Sidekick Captures', fill: '#f1f5f9', stroke: '#64748b' },
      { localKey: 's1', kind: 'sticky', x: 65, y: 95, w: 220, h: 100, text: 'Drop Sidekick notes here or double-click to add', fill: '#fef08a', stroke: '#ca8a04' },
      { localKey: 'f2', kind: 'frame', x: 360, y: 40, w: 280, h: 320, text: '2. AI Agent Synthesis', fill: '#f1f5f9', stroke: '#6366f1' },
      { localKey: 's2', kind: 'sticky', x: 385, y: 95, w: 220, h: 100, text: 'Agent clusters related notes & drafts summary', fill: '#e9d5ff', stroke: '#9333ea' },
      { localKey: 'f3', kind: 'frame', x: 680, y: 40, w: 280, h: 320, text: '3. Human Approval → Wiki / SWM', fill: '#f1f5f9', stroke: '#16a34a' },
      { localKey: 's3', kind: 'sticky', x: 705, y: 95, w: 220, h: 100, text: 'Approved findings promoted to Wiki & Tasks', fill: '#bbf7d0', stroke: '#16a34a' },
      { localKey: 'c1', kind: 'connector', x: 285, y: 145, w: 100, h: 0, text: '', fromKey: 's1', toKey: 's2' },
      { localKey: 'c2', kind: 'connector', x: 605, y: 145, w: 100, h: 0, text: '', fromKey: 's2', toKey: 's3' }
    ]
  },
  {
    id: 'agent-architecture',
    name: 'Human + Agent Architecture',
    description: 'Map services, AI agents, memory boundaries, and review gates.',
    elements: [
      { localKey: 'a1', kind: 'rect', x: 80, y: 120, w: 190, h: 90, text: 'DKG Sidekick / Intake', fill: '#e0f2fe', stroke: '#0284c7' },
      { localKey: 'a2', kind: 'ellipse', x: 340, y: 120, w: 190, h: 90, text: 'AI Agent (Working Memory)', fill: '#fae8ff', stroke: '#a21caf' },
      { localKey: 'a3', kind: 'diamond', x: 610, y: 115, w: 120, h: 100, text: 'Human Gate', fill: '#fef3c7', stroke: '#d97706' },
      { localKey: 'a4', kind: 'rect', x: 810, y: 120, w: 200, h: 90, text: 'Shared Working Memory & DKG V10', fill: '#dcfce7', stroke: '#16a34a' },
      { localKey: 'c1', kind: 'connector', x: 270, y: 165, w: 70, h: 0, text: '', fromKey: 'a1', toKey: 'a2' },
      { localKey: 'c2', kind: 'connector', x: 530, y: 165, w: 80, h: 0, text: '', fromKey: 'a2', toKey: 'a3' },
      { localKey: 'c3', kind: 'connector', x: 730, y: 165, w: 80, h: 0, text: '', fromKey: 'a3', toKey: 'a4' }
    ]
  },
  {
    id: 'sprint-board',
    name: 'Team & Agent Sprint Map',
    description: 'Plan milestones, blockers, and deliverables together.',
    elements: [
      { localKey: 'f1', kind: 'frame', x: 40, y: 40, w: 260, h: 300, text: 'Goals & Priorities', fill: '#f1f5f9', stroke: '#0284c7' },
      { localKey: 's1', kind: 'sticky', x: 65, y: 95, w: 200, h: 90, text: 'Ship v1.1 release', fill: '#bae6fd', stroke: '#0284c7' },
      { localKey: 'f2', kind: 'frame', x: 340, y: 40, w: 260, h: 300, text: 'In Flight (Humans + Agents)', fill: '#f1f5f9', stroke: '#ca8a04' },
      { localKey: 's2', kind: 'sticky', x: 365, y: 95, w: 200, h: 90, text: 'Assign subtasks via MCP', fill: '#fef08a', stroke: '#ca8a04' },
      { localKey: 'f3', kind: 'frame', x: 640, y: 40, w: 260, h: 300, text: 'Risks & Blockers', fill: '#f1f5f9', stroke: '#db2777' },
      { localKey: 's3', kind: 'sticky', x: 665, y: 95, w: 200, h: 90, text: 'Flag open questions here', fill: '#fbcfe8', stroke: '#db2777' }
    ]
  }
]
