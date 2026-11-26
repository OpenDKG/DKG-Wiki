// SPDX-License-Identifier: GPL-3.0-or-later
import { deflateSync } from 'node:zlib'
import * as Y from 'yjs'
import type { WhiteboardElement } from '@opendkg/shared'

export type WhiteboardExportFormat = 'svg' | 'png' | 'pdf'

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
      result.push({
        id,
        kind,
        x: Number(raw.x ?? 0),
        y: Number(raw.y ?? 0),
        w: Math.max(20, Number(raw.w ?? 160)),
        h: Math.max(20, Number(raw.h ?? 80)),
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
        cardLabel: typeof raw.cardLabel === 'string' ? (raw.cardLabel as WhiteboardElement['cardLabel']) : undefined,
        zIndex: typeof raw.zIndex === 'number' ? raw.zIndex : undefined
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
  }
  const pad = 48
  return {
    minX: Math.floor(minX - pad),
    minY: Math.floor(minY - pad),
    width: Math.max(480, Math.ceil(maxX - minX + pad * 2)),
    height: Math.max(320, Math.ceil(maxY - minY + pad * 2))
  }
}

function defaultColors(kind: WhiteboardElement['kind']): { fill: string; stroke: string } {
  switch (kind) {
    case 'sticky':
      return { fill: '#fef08a', stroke: '#ca8a04' }
    case 'frame':
      return { fill: '#f1f5f9', stroke: '#64748b' }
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
      // rect or sticky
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

function parseHexColor(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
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
  // Fill white background
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 255
    pixels[i + 1] = 255
    pixels[i + 2] = 255
    pixels[i + 3] = 255
  }

  const setPixel = (x: number, y: number, r: number, g: number, b: number) => {
    const px = Math.round(x)
    const py = Math.round(y)
    if (px < 0 || py < 0 || px >= width || py >= height) return
    const idx = (py * width + px) * 4
    pixels[idx] = r
    pixels[idx + 1] = g
    pixels[idx + 2] = b
    pixels[idx + 3] = 255
  }

  const fillRect = (rx: number, ry: number, rw: number, rh: number, fill: [number, number, number], stroke: [number, number, number]) => {
    const x0 = Math.max(0, Math.round(rx))
    const y0 = Math.max(0, Math.round(ry))
    const x1 = Math.min(width - 1, Math.round(rx + rw))
    const y1 = Math.min(height - 1, Math.round(ry + rh))
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const isBorder = x <= x0 + 1 || x >= x1 - 1 || y <= y0 + 1 || y >= y1 - 1
        const [r, g, b] = isBorder ? stroke : fill
        setPixel(x, y, r, g, b)
      }
    }
  }

  const drawLine = (x0: number, y0: number, x1: number, y1: number, color: [number, number, number]) => {
    let ix0 = Math.round(x0)
    let iy0 = Math.round(y0)
    const ix1 = Math.round(x1)
    const iy1 = Math.round(y1)
    const dx = Math.abs(ix1 - ix0)
    const dy = -Math.abs(iy1 - iy0)
    const sx = ix0 < ix1 ? 1 : -1
    const sy = iy0 < iy1 ? 1 : -1
    let err = dx + dy
    for (;;) {
      setPixel(ix0, iy0, color[0], color[1], color[2])
      setPixel(ix0 + 1, iy0, color[0], color[1], color[2])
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

  // Subtle header bar
  fillRect(0, 0, width, 28, [241, 245, 249], [203, 213, 225])

  for (const el of elements) {
    const x = (el.x - bounds.minX) * scale
    const y = (el.y - bounds.minY) * scale
    const w = Math.max(8, el.w * scale)
    const h = Math.max(8, el.h * scale)
    const defaults = defaultColors(el.kind)

    if (el.kind === 'connector') {
      const x2 = ((el.endX ?? el.x + el.w) - bounds.minX) * scale
      const y2 = ((el.endY ?? el.y + el.h) - bounds.minY) * scale
      drawLine(x, y, x2, y2, parseHexColor(el.stroke, [71, 85, 105]))
      continue
    }

    if (el.kind === 'smart_card') {
      const card = resolveCardDisplay(el, cardMap)
      const fill: [number, number, number] = card.available ? [238, 242, 255] : [226, 232, 240]
      const stroke: [number, number, number] = card.available ? [79, 70, 229] : [148, 163, 184]
      fillRect(x, y, w, h, fill, stroke)
      // Accent status strip inside card
      fillRect(x + 8, y + 8, Math.min(w - 16, 48), 6, stroke, stroke)
      continue
    }

    const fill = parseHexColor(el.fill ?? defaults.fill, [224, 242, 254])
    const stroke = parseHexColor(el.stroke ?? defaults.stroke, [2, 132, 199])
    fillRect(x, y, w, h, fill, stroke)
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
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter
  ihdr[12] = 0 // interlace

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

function hexToPdfRgb(hex: string | undefined, fallback: [number, number, number]): string {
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
