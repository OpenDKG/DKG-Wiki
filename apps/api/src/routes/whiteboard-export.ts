// SPDX-License-Identifier: GPL-3.0-or-later
import { deflateSync } from 'node:zlib'
import * as Y from 'yjs'
import type { WhiteboardElement } from '@opendkg/shared'

export type WhiteboardExportFormat = 'svg' | 'png' | 'pdf'

const MAX_STROKE_POINTS = 4096
const MIN_STROKE_WIDTH = 1
const MAX_STROKE_WIDTH = 24
const MAX_LINE_RADIUS = 12

export interface ExportResolvedCard {
  elementId: string
  cardId: string
  refNodeId: string | null
  available: boolean
  label: string
  title?: string | null
  status?: string | null
  nodeType?: string | null
}

export interface WhiteboardExportInput {
  title: string
  stateBase64: string
  resolvedCards: ExportResolvedCard[]
}

export interface WhiteboardExportResult {
  format: WhiteboardExportFormat
  mimeType: string
  bytes: Buffer
  text?: string
  elementCount: number
}

function clampStrokeWidth(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  return Math.min(MAX_STROKE_WIDTH, Math.max(MIN_STROKE_WIDTH, raw))
}

function parsePoints(raw: unknown): Array<{ x: number; y: number }> | undefined {
  if (!Array.isArray(raw)) return undefined
  const pts: Array<{ x: number; y: number }> = []
  for (const item of raw) {
    if (pts.length >= MAX_STROKE_POINTS) break
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      if (
        typeof rec.x === 'number' &&
        Number.isFinite(rec.x) &&
        typeof rec.y === 'number' &&
        Number.isFinite(rec.y)
      ) {
        pts.push({ x: rec.x, y: rec.y })
      }
    }
  }
  return pts.length > 0 ? pts : undefined
}

export function extractElementsFromYjs(stateBase64: string): WhiteboardElement[] {
  const doc = new Y.Doc()
  try {
    if (stateBase64) {
      const bytes = Uint8Array.from(Buffer.from(stateBase64, 'base64'))
      if (bytes.length > 0) Y.applyUpdate(doc, bytes)
    }
    const elementsMap = doc.getMap<Record<string, unknown>>('elements')
    const orderArray = doc.getArray<string>('order')
    const seen = new Set<string>()
    const result: WhiteboardElement[] = []

    const pushElement = (id: string, raw: Record<string, unknown> | undefined) => {
      if (!raw || seen.has(id)) return
      seen.add(id)
      const kind = String(raw.kind ?? 'rect') as WhiteboardElement['kind']
      const x = Number(raw.x ?? 0)
      const y = Number(raw.y ?? 0)
      const rawW = Number(raw.w ?? (kind === 'freehand' ? 20 : 160))
      const rawH = Number(raw.h ?? (kind === 'freehand' ? 20 : 80))
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) {
        return
      }
      if (raw.endX !== undefined && (typeof raw.endX !== 'number' || !Number.isFinite(raw.endX))) {
        return
      }
      if (raw.endY !== undefined && (typeof raw.endY !== 'number' || !Number.isFinite(raw.endY))) {
        return
      }
      const w = kind === 'freehand' ? Math.max(4, rawW) : Math.max(20, rawW)
      const h = kind === 'freehand' ? Math.max(4, rawH) : Math.max(20, rawH)
      result.push({
        id,
        kind,
        x,
        y,
        w,
        h,
        text: typeof raw.text === 'string' ? raw.text : undefined,
        fill: typeof raw.fill === 'string' ? raw.fill : undefined,
        stroke: typeof raw.stroke === 'string' ? raw.stroke : undefined,
        strokeWidth: clampStrokeWidth(raw.strokeWidth),
        points: parsePoints(raw.points),
        fromElementId: typeof raw.fromElementId === 'string' ? raw.fromElementId : null,
        toElementId: typeof raw.toElementId === 'string' ? raw.toElementId : null,
        endX: typeof raw.endX === 'number' ? raw.endX : undefined,
        endY: typeof raw.endY === 'number' ? raw.endY : undefined,
        groupId: typeof raw.groupId === 'string' ? raw.groupId : null,
        cardId: typeof raw.cardId === 'string' ? raw.cardId : null,
        refNodeId: typeof raw.refNodeId === 'string' ? raw.refNodeId : null,
        cardLabel: typeof raw.cardLabel === 'string' ? (raw.cardLabel as WhiteboardElement['cardLabel']) : undefined,
        zIndex: typeof raw.zIndex === 'number' && Number.isFinite(raw.zIndex) ? raw.zIndex : undefined
      })
    }

    for (const id of orderArray.toArray()) {
      pushElement(id, elementsMap.get(id))
    }
    for (const [id, raw] of elementsMap.entries()) {
      pushElement(id, raw)
    }

    return result
  } finally {
    doc.destroy()
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function computeBounds(elements: WhiteboardElement[]): { minX: number; minY: number; width: number; height: number } {
  if (elements.length === 0) {
    return { minX: 0, minY: 0, width: 800, height: 500 }
  }
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const el of elements) {
    minX = Math.min(minX, el.x, el.endX ?? el.x)
    minY = Math.min(minY, el.y, el.endY ?? el.y)
    maxX = Math.max(maxX, el.x + el.w, el.endX ?? el.x)
    maxY = Math.max(maxY, el.y + el.h, el.endY ?? el.y)
    if (el.kind === 'freehand' && el.points) {
      for (const pt of el.points) {
        minX = Math.min(minX, el.x + pt.x)
        minY = Math.min(minY, el.y + pt.y)
        maxX = Math.max(maxX, el.x + pt.x)
        maxY = Math.max(maxY, el.y + pt.y)
      }
    }
  }
  const padX = 48
  const padTop = 56
  const padBottom = 48
  return {
    minX: Math.floor(minX - padX),
    minY: Math.floor(minY - padTop),
    width: Math.max(480, Math.ceil(maxX - minX + padX * 2)),
    height: Math.max(320, Math.ceil(maxY - minY + padTop + padBottom))
  }
}

function defaultColors(kind: WhiteboardElement['kind']): { fill: string; stroke: string } {
  switch (kind) {
    case 'sticky':
      return { fill: '#fef08a', stroke: '#ca8a04' }
    case 'frame':
      return { fill: '#f1f5f9', stroke: '#64748b' }
    case 'ellipse':
      return { fill: '#dcfce7', stroke: '#16a34a' }
    case 'diamond':
      return { fill: '#fae8ff', stroke: '#a21caf' }
    case 'freehand':
      return { fill: 'none', stroke: '#0f172a' }
    case 'smart_card':
      return { fill: '#eef2ff', stroke: '#4f46e5' }
    case 'text':
      return { fill: 'none', stroke: 'none' }
    default:
      return { fill: '#e0f2fe', stroke: '#0284c7' }
  }
}

function resolveCardDisplay(
  el: WhiteboardElement,
  cardMap: Map<string, ExportResolvedCard>
): { label: string; title: string; status: string; available: boolean } {
  const resolved = cardMap.get(el.id)
  if (!resolved) {
    if (el.refNodeId) {
      return { label: 'not available', title: 'not available', status: 'restricted', available: false }
    }
    return { label: el.cardLabel ?? 'card', title: el.text ?? 'Card', status: 'unlinked', available: true }
  }
  if (!resolved.available) {
    return { label: 'not available', title: 'not available', status: 'unavailable', available: false }
  }
  return {
    label: resolved.label,
    title: resolved.title || el.text || resolved.label,
    status: resolved.status ?? 'active',
    available: true
  }
}

function freehandSvgPath(el: WhiteboardElement, offsetX: number, offsetY: number): string {
  const pts = el.points && el.points.length > 0 ? el.points : [{ x: 0, y: 0 }, { x: el.w, y: el.h }]
  return pts
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${Math.round(el.x + pt.x + offsetX)} ${Math.round(el.y + pt.y + offsetY)}`)
    .join(' ')
}

export function exportWhiteboardSvg(input: WhiteboardExportInput): WhiteboardExportResult {
  const elements = extractElementsFromYjs(input.stateBase64)
  const cardMap = new Map(input.resolvedCards.map((c) => [c.elementId, c]))
  const bounds = computeBounds(elements)
  const offsetX = -bounds.minX
  const offsetY = -bounds.minY

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${bounds.width}" height="${bounds.height}" viewBox="0 0 ${bounds.width} ${bounds.height}">`,
    `<defs><marker id="wb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#475569"/></marker></defs>`,
    `<rect x="0" y="0" width="${bounds.width}" height="${bounds.height}" fill="#ffffff"/>`,
    `<text x="20" y="26" font-family="sans-serif" font-size="14" font-weight="600" fill="#0f172a">${escapeXml(input.title)}</text>`
  ]

  for (const el of elements) {
    const x = Math.round(el.x + offsetX)
    const y = Math.round(el.y + offsetY)
    const w = Math.round(el.w)
    const h = Math.round(el.h)
    const defaults = defaultColors(el.kind)
    const fill = el.fill ?? defaults.fill
    const stroke = el.stroke ?? defaults.stroke

    if (el.kind === 'frame') {
      parts.push(
        `<g data-id="${escapeXml(el.id)}" data-kind="frame">` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${escapeXml(fill)}" fill-opacity="0.45" stroke="${escapeXml(stroke)}" stroke-width="1.5" stroke-dasharray="6 4"/>` +
          `<text x="${x + 12}" y="${y + 20}" font-family="sans-serif" font-size="12" font-weight="600" fill="#334155">${escapeXml(el.text ?? 'Frame')}</text>` +
          `</g>`
      )
    } else if (el.kind === 'connector') {
      const x2 = Math.round((el.endX ?? el.x + w) + offsetX)
      const y2 = Math.round((el.endY ?? el.y + h) + offsetY)
      parts.push(
        `<line data-id="${escapeXml(el.id)}" data-kind="connector" x1="${x}" y1="${y}" x2="${x2}" y2="${y2}" stroke="${escapeXml(stroke === 'none' ? '#475569' : stroke)}" stroke-width="2" marker-end="url(#wb-arrow)"/>`
      )
    } else if (el.kind === 'freehand') {
      parts.push(
        `<path data-id="${escapeXml(el.id)}" data-kind="freehand" d="${freehandSvgPath(el, offsetX, offsetY)}" fill="none" stroke="${escapeXml(stroke === 'none' ? '#0f172a' : stroke)}" stroke-width="${el.strokeWidth ?? 2.5}" stroke-linecap="round" stroke-linejoin="round"/>`
      )
    } else if (el.kind === 'ellipse') {
      parts.push(
        `<g data-id="${escapeXml(el.id)}" data-kind="ellipse">` +
          `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="2"/>` +
          (el.text
            ? `<text x="${x + w / 2}" y="${y + h / 2 + 4}" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#0f172a">${escapeXml(el.text)}</text>`
            : '') +
          `</g>`
      )
    } else if (el.kind === 'diamond') {
      const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`
      parts.push(
        `<g data-id="${escapeXml(el.id)}" data-kind="diamond">` +
          `<polygon points="${pts}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="2"/>` +
          (el.text
            ? `<text x="${x + w / 2}" y="${y + h / 2 + 4}" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#0f172a">${escapeXml(el.text)}</text>`
            : '') +
          `</g>`
      )
    } else if (el.kind === 'text') {
      parts.push(
        `<text data-id="${escapeXml(el.id)}" data-kind="text" x="${x}" y="${y + 18}" font-family="sans-serif" font-size="15" fill="#0f172a">${escapeXml(el.text ?? 'Text')}</text>`
      )
    } else if (el.kind === 'smart_card') {
      const card = resolveCardDisplay(el, cardMap)
      const cardFill = card.available ? '#eef2ff' : '#e2e8f0'
      const cardStroke = card.available ? '#4f46e5' : '#94a3b8'
      const titleColor = card.available ? '#0f172a' : '#64748b'
      parts.push(
        `<g data-id="${escapeXml(el.id)}" data-kind="smart_card">` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${cardFill}" stroke="${cardStroke}" stroke-width="2"/>` +
          `<text x="${x + 12}" y="${y + 22}" font-family="sans-serif" font-size="11" font-weight="700" fill="${cardStroke}">${escapeXml(card.label.toUpperCase())}</text>` +
          `<text x="${x + 12}" y="${y + 44}" font-family="sans-serif" font-size="13" font-weight="600" fill="${titleColor}">${escapeXml(card.title)}</text>` +
          `<text x="${x + 12}" y="${y + 64}" font-family="sans-serif" font-size="11" fill="#475569">${escapeXml(card.status)}</text>` +
          `</g>`
      )
    } else {
      const rx = el.kind === 'sticky' ? 4 : 8
      parts.push(
        `<g data-id="${escapeXml(el.id)}" data-kind="${escapeXml(el.kind)}">` +
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="2"/>` +
          (el.text
            ? `<text x="${x + 12}" y="${y + 24}" font-family="sans-serif" font-size="13" fill="#0f172a">${escapeXml(el.text)}</text>`
            : '') +
          `</g>`
      )
    }
  }

  parts.push('</svg>')
  const text = parts.join('\n')
  return {
    format: 'svg',
    mimeType: 'image/svg+xml',
    bytes: Buffer.from(text, 'utf8'),
    text,
    elementCount: elements.length
  }
}

/** Pure-TS CRC32 for PNG chunk checksums. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([len, typeBytes, data, crcBuf])
}

type Rgb = [number, number, number]

function parseHexColor(hex: string | undefined, fallback: Rgb): Rgb {
  if (!hex || !hex.startsWith('#')) return fallback
  const clean = hex.slice(1)
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16)
    const g = Number.parseInt(clean.slice(2, 4), 16)
    const b = Number.parseInt(clean.slice(4, 6), 16)
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b]
  }
  return fallback
}

/**
 * Compact 5x7 ASCII bitmap font (32..95 uppercase + basic symbols; lowercase maps to upper for glyphs 97..122,
 * OR distinct lowercase strokes where defined) encoded as 5 column bytes (LSB at top, 7 bits high).
 */
const FONT_5X7: Record<string, readonly number[]> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x00, 0x00, 0x5f, 0x00, 0x00],
  '"': [0x00, 0x07, 0x00, 0x07, 0x00],
  '#': [0x14, 0x7f, 0x14, 0x7f, 0x14],
  '$': [0x24, 0x2a, 0x7f, 0x2a, 0x12],
  '%': [0x23, 0x13, 0x08, 0x64, 0x62],
  '&': [0x36, 0x49, 0x55, 0x22, 0x50],
  "'": [0x00, 0x05, 0x03, 0x00, 0x00],
  '(': [0x00, 0x1c, 0x22, 0x41, 0x00],
  ')': [0x00, 0x41, 0x22, 0x1c, 0x00],
  '*': [0x14, 0x08, 0x3e, 0x08, 0x14],
  '+': [0x08, 0x08, 0x3e, 0x08, 0x08],
  ',': [0x00, 0x50, 0x30, 0x00, 0x00],
  '-': [0x08, 0x08, 0x08, 0x08, 0x08],
  '.': [0x00, 0x60, 0x60, 0x00, 0x00],
  '/': [0x20, 0x10, 0x08, 0x04, 0x02],
  '0': [0x3e, 0x51, 0x49, 0x45, 0x3e],
  '1': [0x00, 0x42, 0x7f, 0x40, 0x00],
  '2': [0x42, 0x61, 0x51, 0x49, 0x46],
  '3': [0x21, 0x41, 0x45, 0x4b, 0x31],
  '4': [0x18, 0x14, 0x12, 0x7f, 0x10],
  '5': [0x27, 0x45, 0x45, 0x45, 0x39],
  '6': [0x3c, 0x4a, 0x49, 0x49, 0x30],
  '7': [0x01, 0x71, 0x09, 0x05, 0x03],
  '8': [0x36, 0x49, 0x49, 0x49, 0x36],
  '9': [0x06, 0x49, 0x49, 0x29, 0x1e],
  ':': [0x00, 0x36, 0x36, 0x00, 0x00],
  ';': [0x00, 0x56, 0x36, 0x00, 0x00],
  '<': [0x08, 0x14, 0x22, 0x41, 0x00],
  '=': [0x14, 0x14, 0x14, 0x14, 0x14],
  '>': [0x00, 0x41, 0x22, 0x14, 0x08],
  '?': [0x02, 0x01, 0x51, 0x09, 0x06],
  '@': [0x32, 0x49, 0x79, 0x41, 0x3e],
  A: [0x7e, 0x11, 0x11, 0x11, 0x7e],
  B: [0x7f, 0x49, 0x49, 0x49, 0x36],
  C: [0x3e, 0x41, 0x41, 0x41, 0x22],
  D: [0x7f, 0x41, 0x41, 0x22, 0x1c],
  E: [0x7f, 0x49, 0x49, 0x49, 0x41],
  F: [0x7f, 0x09, 0x09, 0x09, 0x01],
  G: [0x3e, 0x41, 0x49, 0x49, 0x7a],
  H: [0x7f, 0x08, 0x08, 0x08, 0x7f],
  I: [0x00, 0x41, 0x7f, 0x41, 0x00],
  J: [0x20, 0x40, 0x41, 0x3f, 0x01],
  K: [0x7f, 0x08, 0x14, 0x22, 0x41],
  L: [0x7f, 0x40, 0x40, 0x40, 0x40],
  M: [0x7f, 0x02, 0x0c, 0x02, 0x7f],
  N: [0x7f, 0x04, 0x08, 0x10, 0x7f],
  O: [0x3e, 0x41, 0x41, 0x41, 0x3e],
  P: [0x7f, 0x09, 0x09, 0x09, 0x06],
  Q: [0x3e, 0x41, 0x51, 0x21, 0x5e],
  R: [0x7f, 0x09, 0x19, 0x29, 0x46],
  S: [0x46, 0x49, 0x49, 0x49, 0x31],
  T: [0x01, 0x01, 0x7f, 0x01, 0x01],
  U: [0x3f, 0x40, 0x40, 0x40, 0x3f],
  V: [0x1f, 0x20, 0x40, 0x20, 0x1f],
  W: [0x3f, 0x40, 0x38, 0x40, 0x3f],
  X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x07, 0x08, 0x70, 0x08, 0x07],
  Z: [0x61, 0x51, 0x49, 0x45, 0x43],
  '[': [0x00, 0x7f, 0x41, 0x41, 0x00],
  '\\': [0x02, 0x04, 0x08, 0x10, 0x20],
  ']': [0x00, 0x41, 0x41, 0x7f, 0x00],
  '^': [0x04, 0x02, 0x01, 0x02, 0x04],
  _: [0x40, 0x40, 0x40, 0x40, 0x40],
  '`': [0x00, 0x01, 0x02, 0x04, 0x00],
  a: [0x20, 0x54, 0x54, 0x54, 0x78],
  b: [0x7f, 0x48, 0x44, 0x44, 0x38],
  c: [0x38, 0x44, 0x44, 0x44, 0x20],
  d: [0x38, 0x44, 0x44, 0x48, 0x7f],
  e: [0x38, 0x54, 0x54, 0x54, 0x18],
  f: [0x08, 0x7e, 0x09, 0x01, 0x02],
  g: [0x0c, 0x52, 0x52, 0x52, 0x3e],
  h: [0x7f, 0x08, 0x04, 0x04, 0x78],
  i: [0x00, 0x44, 0x7d, 0x40, 0x00],
  j: [0x20, 0x40, 0x44, 0x3d, 0x00],
  k: [0x7f, 0x10, 0x28, 0x44, 0x00],
  l: [0x00, 0x41, 0x7f, 0x40, 0x00],
  m: [0x7c, 0x04, 0x18, 0x04, 0x78],
  n: [0x7c, 0x08, 0x04, 0x04, 0x78],
  o: [0x38, 0x44, 0x44, 0x44, 0x38],
  p: [0x7c, 0x14, 0x14, 0x14, 0x08],
  q: [0x08, 0x14, 0x14, 0x18, 0x7c],
  r: [0x7c, 0x08, 0x04, 0x04, 0x08],
  s: [0x48, 0x54, 0x54, 0x54, 0x20],
  t: [0x04, 0x3f, 0x44, 0x40, 0x20],
  u: [0x3c, 0x40, 0x40, 0x20, 0x7c],
  v: [0x1c, 0x20, 0x40, 0x20, 0x1c],
  w: [0x3c, 0x40, 0x30, 0x40, 0x3c],
  x: [0x44, 0x28, 0x10, 0x28, 0x44],
  y: [0x0c, 0x50, 0x50, 0x50, 0x3c],
  z: [0x44, 0x64, 0x54, 0x4c, 0x44]
}

export function exportWhiteboardPng(input: WhiteboardExportInput): WhiteboardExportResult {
  const elements = extractElementsFromYjs(input.stateBase64)
  const cardMap = new Map(input.resolvedCards.map((c) => [c.elementId, c]))
  const bounds = computeBounds(elements)

  const width = Math.min(1600, Math.max(640, bounds.width))
  const height = Math.min(1200, Math.max(420, bounds.height))
  const scaleX = width / bounds.width
  const scaleY = height / bounds.height
  const scale = Math.min(scaleX, scaleY, 1)

  const pixels = new Uint8Array(width * height * 4)
  pixels.fill(255)

  const setPixel = (x: number, y: number, color: Rgb) => {
    const px = Math.round(x)
    const py = Math.round(y)
    if (px < 0 || py < 0 || px >= width || py >= height) return
    const idx = (py * width + px) * 4
    pixels[idx] = color[0]
    pixels[idx + 1] = color[1]
    pixels[idx + 2] = color[2]
    pixels[idx + 3] = 255
  }

  const fillRect = (rx: number, ry: number, rw: number, rh: number, fill: Rgb, stroke: Rgb, dashed = false) => {
    const x0 = Math.max(0, Math.round(rx))
    const y0 = Math.max(0, Math.round(ry))
    const x1 = Math.min(width - 1, Math.round(rx + rw))
    const y1 = Math.min(height - 1, Math.round(ry + rh))
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const isBorder = x <= x0 + 1 || x >= x1 - 1 || y <= y0 + 1 || y >= y1 - 1
        if (isBorder) {
          if (dashed && (((x + y) >> 2) & 1) === 1) {
            setPixel(x, y, fill)
          } else {
            setPixel(x, y, stroke)
          }
        } else {
          setPixel(x, y, fill)
        }
      }
    }
  }

  const fillEllipse = (rx: number, ry: number, rw: number, rh: number, fill: Rgb, stroke: Rgb) => {
    const cx = rx + rw / 2
    const cy = ry + rh / 2
    const a = Math.max(2, rw / 2)
    const b = Math.max(2, rh / 2)
    const x0 = Math.max(0, Math.floor(rx))
    const y0 = Math.max(0, Math.floor(ry))
    const x1 = Math.min(width - 1, Math.ceil(rx + rw))
    const y1 = Math.min(height - 1, Math.ceil(ry + rh))
    const innerFactor = Math.max(0, (Math.min(a, b) - 2.2) / Math.min(a, b))
    const innerThreshold = innerFactor * innerFactor
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const nx = (x - cx) / a
        const ny = (y - cy) / b
        const d2 = nx * nx + ny * ny
        if (d2 <= 1.0) {
          setPixel(x, y, d2 >= innerThreshold ? stroke : fill)
        }
      }
    }
  }

  const fillDiamond = (rx: number, ry: number, rw: number, rh: number, fill: Rgb, stroke: Rgb) => {
    const cx = rx + rw / 2
    const cy = ry + rh / 2
    const a = Math.max(2, rw / 2)
    const b = Math.max(2, rh / 2)
    const x0 = Math.max(0, Math.floor(rx))
    const y0 = Math.max(0, Math.floor(ry))
    const x1 = Math.min(width - 1, Math.ceil(rx + rw))
    const y1 = Math.min(height - 1, Math.ceil(ry + rh))
    const innerThreshold = Math.max(0, 1 - 2.5 / Math.min(a, b))
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const d = Math.abs(x - cx) / a + Math.abs(y - cy) / b
        if (d <= 1.0) {
          setPixel(x, y, d >= innerThreshold ? stroke : fill)
        }
      }
    }
  }

  const fillTriangle = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
    color: Rgb
  ) => {
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)))
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx)))
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)))
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy)))
    const area = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
      (px - rx) * (qy - ry) - (qx - rx) * (py - ry)
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const d1 = area(x, y, ax, ay, bx, by)
        const d2 = area(x, y, bx, by, cx, cy)
        const d3 = area(x, y, cx, cy, ax, ay)
        const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
        const hasPos = d1 > 0 || d2 > 0 || d3 > 0
        if (!(hasNeg && hasPos)) setPixel(x, y, color)
      }
    }
  }

  const drawLine = (x0: number, y0: number, x1: number, y1: number, color: Rgb, thickness = 2) => {
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      !Number.isFinite(thickness)
    ) {
      return
    }
    let ix0 = Math.round(x0)
    let iy0 = Math.round(y0)
    const ix1 = Math.round(x1)
    const iy1 = Math.round(y1)
    const dx = Math.abs(ix1 - ix0)
    const dy = -Math.abs(iy1 - iy0)
    const sx = ix0 < ix1 ? 1 : -1
    const sy = iy0 < iy1 ? 1 : -1
    let err = dx + dy
    const clampedThickness = Math.min(MAX_STROKE_WIDTH, Math.max(MIN_STROKE_WIDTH, Math.round(thickness)))
    const r = Math.min(MAX_LINE_RADIUS, Math.max(0, Math.floor(clampedThickness / 2)))
    const maxSteps = (width + height) * 4 + 64
    for (let steps = 0; steps < maxSteps; steps += 1) {
      for (let oy = -r; oy <= r; oy += 1) {
        for (let ox = -r; ox <= r; ox += 1) {
          setPixel(ix0 + ox, iy0 + oy, color)
        }
      }
      if (ix0 === ix1 && iy0 === iy1) break
      const e2 = 2 * err
      if (e2 >= dy) {
        err += dy
        ix0 += sx
      }
      if (e2 <= dx) {
        err += dx
        iy0 += sy
      }
    }
  }

  const drawText = (
    text: string,
    startX: number,
    startY: number,
    color: Rgb,
    maxWidthPx = width - startX - 8,
    fontScale = 2
  ) => {
    const clean = text.replace(/\s+/g, ' ').trim()
    if (!clean || maxWidthPx <= 6) return
    const advance = 6 * fontScale
    const maxChars = Math.max(1, Math.floor(maxWidthPx / advance))
    const display =
      clean.length > maxChars && maxChars > 3 ? `${clean.slice(0, maxChars - 3)}...` : clean.slice(0, maxChars)
    let cursorX = Math.round(startX)
    const cursorY = Math.round(startY)
    for (let i = 0; i < display.length; i += 1) {
      const ch = display[i]!
      const norm = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      const glyph = FONT_5X7[ch] ?? FONT_5X7[norm] ?? FONT_5X7[norm.toUpperCase()] ?? FONT_5X7['?']!
      for (let col = 0; col < 5; col += 1) {
        const colBits = glyph[col]!
        for (let row = 0; row < 7; row += 1) {
          if ((colBits & (1 << row)) !== 0) {
            for (let sy = 0; sy < fontScale; sy += 1) {
              for (let sx = 0; sx < fontScale; sx += 1) {
                setPixel(cursorX + col * fontScale + sx, cursorY + row * fontScale + sy, color)
              }
            }
          }
        }
      }
      cursorX += advance
    }
  }

  // Header bar with board title
  fillRect(0, 0, width, 30, [241, 245, 249], [203, 213, 225])
  drawText(input.title, 12, 8, [15, 23, 42], width - 24, 2)

  for (const el of elements) {
    const x = (el.x - bounds.minX) * scale
    const y = (el.y - bounds.minY) * scale
    const w = Math.max(8, el.w * scale)
    const h = Math.max(8, el.h * scale)
    const defaults = defaultColors(el.kind)

    if (el.kind === 'connector') {
      const x2 = ((el.endX ?? el.x + el.w) - bounds.minX) * scale
      const y2 = ((el.endY ?? el.y + el.h) - bounds.minY) * scale
      const color = parseHexColor(el.stroke === 'none' ? undefined : el.stroke, [71, 85, 105])
      drawLine(x, y, x2, y2, color, 2)
      const angle = Math.atan2(y2 - y, x2 - x)
      const arrowLen = 11
      const spread = 0.45
      const ax = x2 - arrowLen * Math.cos(angle - spread)
      const ay = y2 - arrowLen * Math.sin(angle - spread)
      const bx = x2 - arrowLen * Math.cos(angle + spread)
      const by = y2 - arrowLen * Math.sin(angle + spread)
      fillTriangle(x2, y2, ax, ay, bx, by, color)
      continue
    }

    if (el.kind === 'freehand') {
      const pts =
        el.points && el.points.length > 0
          ? el.points.slice(0, MAX_STROKE_POINTS)
          : [{ x: 0, y: 0 }, { x: el.w, y: el.h }]
      const strokeWidth = Math.min(MAX_STROKE_WIDTH, Math.max(2, Math.round(el.strokeWidth ?? 2)))
      const color = parseHexColor(el.stroke === 'none' ? undefined : el.stroke, [15, 23, 42])
      for (let i = 0; i < pts.length - 1; i += 1) {
        const p0 = pts[i]!
        const p1 = pts[i + 1]!
        drawLine(
          (el.x + p0.x - bounds.minX) * scale,
          (el.y + p0.y - bounds.minY) * scale,
          (el.x + p1.x - bounds.minX) * scale,
          (el.y + p1.y - bounds.minY) * scale,
          color,
          strokeWidth
        )
      }
      continue
    }

    if (el.kind === 'smart_card') {
      const card = resolveCardDisplay(el, cardMap)
      const fill: Rgb = card.available ? [238, 242, 255] : [226, 232, 240]
      const stroke: Rgb = card.available ? [79, 70, 229] : [148, 163, 184]
      const titleColor: Rgb = card.available ? [15, 23, 42] : [100, 116, 139]
      fillRect(x, y, w, h, fill, stroke)
      const badgeLabel = card.label.toUpperCase()
      const badgeW = Math.min(w - 16, Math.max(36, badgeLabel.length * 6 + 10))
      fillRect(x + 8, y + 8, badgeW, 13, stroke, stroke)
      drawText(badgeLabel, x + 13, y + 11, [255, 255, 255], badgeW - 6, 1)
      drawText(card.title, x + 10, y + 29, titleColor, w - 20, 2)
      drawText(card.status, x + 10, y + h - 18, [71, 85, 105], w - 20, 1)
      continue
    }

    if (el.kind === 'text') {
      drawText(el.text ?? 'Text', x + 2, y + 6, parseHexColor(el.stroke, [15, 23, 42]), width - x - 12, 2)
      continue
    }

    if (el.kind === 'frame') {
      const fill = parseHexColor(el.fill ?? defaults.fill, [241, 245, 249])
      const stroke = parseHexColor(el.stroke ?? defaults.stroke, [100, 116, 139])
      fillRect(x, y, w, h, fill, stroke, true)
      drawText(el.text ?? 'Frame', x + 10, y + 8, [51, 65, 85], w - 20, 1)
      continue
    }

    const fill = parseHexColor(el.fill ?? defaults.fill, [224, 242, 254])
    const stroke = parseHexColor(el.stroke ?? defaults.stroke, [2, 132, 199])

    if (el.kind === 'ellipse') {
      fillEllipse(x, y, w, h, fill, stroke)
      if (el.text) {
        const textWidth = Math.min(w - 16, el.text.trim().length * 12)
        drawText(el.text, x + (w - textWidth) / 2, y + h / 2 - 7, [15, 23, 42], w - 16, 2)
      }
      continue
    }

    if (el.kind === 'diamond') {
      fillDiamond(x, y, w, h, fill, stroke)
      if (el.text) {
        const maxW = w * 0.65
        const textWidth = Math.min(maxW, el.text.trim().length * 6)
        drawText(el.text, x + (w - textWidth) / 2, y + h / 2 - 4, [15, 23, 42], maxW, 1)
      }
      continue
    }

    fillRect(x, y, w, h, fill, stroke)
    if (el.text) {
      drawText(el.text, x + 10, y + 12, [15, 23, 42], w - 20, 2)
    }
  }

  // Encode raw scanlines with filter byte 0 per row
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), rowStart + 1)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = deflateSync(raw)
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const bytes = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])

  return {
    format: 'png',
    mimeType: 'image/png',
    bytes,
    elementCount: elements.length
  }
}

function escapePdfText(value: string): string {
  return value
    .replace(/[^\x20-\x7e]/g, '?')
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)')
}

function hexToPdfRgb(hex: string | undefined, fallback: Rgb): string {
  const [r, g, b] = parseHexColor(hex, fallback)
  return `${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)}`
}

export function exportWhiteboardPdf(input: WhiteboardExportInput): WhiteboardExportResult {
  const elements = extractElementsFromYjs(input.stateBase64)
  const cardMap = new Map(input.resolvedCards.map((c) => [c.elementId, c]))
  const bounds = computeBounds(elements)

  const pageW = 792
  const pageH = 612
  const margin = 36
  const scale = Math.min((pageW - margin * 2) / bounds.width, (pageH - margin * 2 - 28) / bounds.height, 1)

  const ops: string[] = [
    'q',
    '1 1 1 rg',
    `0 0 ${pageW} ${pageH} re f`,
    '0.059 0.090 0.165 rg',
    `BT /F1 14 Tf ${margin} ${pageH - margin} Td (${escapePdfText(input.title)}) Tj ET`
  ]

  const toPdfX = (wx: number) => margin + (wx - bounds.minX) * scale
  const toPdfY = (wy: number) => pageH - margin - 28 - (wy - bounds.minY) * scale

  for (const el of elements) {
    const x = toPdfX(el.x)
    const w = Math.max(12, el.w * scale)
    const h = Math.max(12, el.h * scale)
    const yBottom = toPdfY(el.y) - h
    const defaults = defaultColors(el.kind)

    if (el.kind === 'connector') {
      const x1 = toPdfX(el.x)
      const y1 = toPdfY(el.y)
      const x2 = toPdfX(el.endX ?? el.x + el.w)
      const y2 = toPdfY(el.endY ?? el.y + el.h)
      ops.push(`${hexToPdfRgb(el.stroke, [71, 85, 105])} RG 1.5 w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`)
      continue
    }

    if (el.kind === 'freehand') {
      const pts = el.points && el.points.length > 0 ? el.points : [{ x: 0, y: 0 }, { x: el.w, y: el.h }]
      const pathCmds = pts
        .map((pt, idx) => `${toPdfX(el.x + pt.x).toFixed(2)} ${toPdfY(el.y + pt.y).toFixed(2)} ${idx === 0 ? 'm' : 'l'}`)
        .join(' ')
      ops.push(`${hexToPdfRgb(el.stroke, [15, 23, 42])} RG 1.5 w ${pathCmds} S`)
      continue
    }

    if (el.kind === 'smart_card') {
      const card = resolveCardDisplay(el, cardMap)
      const fillRgb = card.available ? '0.933 0.949 1.000' : '0.886 0.910 0.941'
      const strokeRgb = card.available ? '0.310 0.275 0.898' : '0.580 0.639 0.722'
      ops.push(`${fillRgb} rg ${strokeRgb} RG 1.2 w ${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`)
      ops.push(`0.059 0.090 0.165 rg BT /F1 9 Tf ${(x + 8).toFixed(2)} ${(yBottom + h - 14).toFixed(2)} Td (${escapePdfText(`[${card.label.toUpperCase()}] ${card.title}`)}) Tj ET`)
      ops.push(`0.278 0.333 0.412 rg BT /F1 8 Tf ${(x + 8).toFixed(2)} ${(yBottom + h - 26).toFixed(2)} Td (${escapePdfText(card.status)}) Tj ET`)
      continue
    }

    if (el.kind === 'text') {
      ops.push(`0.059 0.090 0.165 rg BT /F1 11 Tf ${x.toFixed(2)} ${(toPdfY(el.y) - 12).toFixed(2)} Td (${escapePdfText(el.text ?? 'Text')}) Tj ET`)
      continue
    }

    const fillRgb = hexToPdfRgb(el.fill ?? defaults.fill, [224, 242, 254])
    const strokeRgb = hexToPdfRgb(el.stroke ?? defaults.stroke, [2, 132, 199])
    ops.push(`${fillRgb} rg ${strokeRgb} RG 1 w ${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`)
    if (el.text) {
      ops.push(`0.059 0.090 0.165 rg BT /F1 10 Tf ${(x + 6).toFixed(2)} ${(yBottom + h - 15).toFixed(2)} Td (${escapePdfText(el.text)}) Tj ET`)
    }
  }

  ops.push('Q')
  const stream = ops.join('\n')

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj\n`
  ]

  const header = '%PDF-1.4\n'
  const offsets: number[] = []
  let cursor = Buffer.byteLength(header, 'ascii')
  for (const obj of objects) {
    offsets.push(cursor)
    cursor += Buffer.byteLength(obj, 'ascii')
  }

  const xrefLines = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f ']
  for (const offset of offsets) {
    xrefLines.push(`${String(offset).padStart(10, '0')} 00000 n `)
  }
  const trailer = `${xrefLines.join('\n')}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`
  const pdfString = header + objects.join('') + trailer

  return {
    format: 'pdf',
    mimeType: 'application/pdf',
    bytes: Buffer.from(pdfString, 'ascii'),
    elementCount: elements.length
  }
}

export function renderWhiteboardExport(
  format: WhiteboardExportFormat,
  input: WhiteboardExportInput
): WhiteboardExportResult {
  if (format === 'svg') return exportWhiteboardSvg(input)
  if (format === 'png') return exportWhiteboardPng(input)
  return exportWhiteboardPdf(input)
}
