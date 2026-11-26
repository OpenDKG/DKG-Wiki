// SPDX-License-Identifier: GPL-3.0-or-later
import { inflateRawSync, inflateSync } from 'node:zlib'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'

export class ExtractionSecurityError extends Error {
  constructor(
    readonly code: 'zip_bomb_detected' | 'invalid_archive' | 'invalid_document',
    message: string
  ) {
    super(message)
    this.name = 'ExtractionSecurityError'
  }
}

export interface ZipSafetyLimits {
  maxEntries: number
  maxEntryUncompressedBytes: number
  maxTotalUncompressedBytes: number
  maxCompressionRatio: number
}

export const DEFAULT_ZIP_LIMITS: ZipSafetyLimits = {
  maxEntries: 500,
  maxEntryUncompressedBytes: 10 * 1024 * 1024,
  maxTotalUncompressedBytes: 32 * 1024 * 1024,
  maxCompressionRatio: 100
}

export type ExtractedDocumentKind =
  | 'markdown'
  | 'text'
  | 'csv'
  | 'json'
  | 'image'
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'binary'

export interface ExtractedDocument {
  kind: ExtractedDocumentKind
  mimeType: string
  text: string
  framedText: string
  preview: Record<string, unknown>
  metadata: Record<string, unknown>
}

const EXT_TO_MIME: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

export function inferMimeType(filename: string, providedMime?: string): string {
  const cleanProvided = providedMime?.split(';')[0]?.trim().toLowerCase()
  if (cleanProvided && cleanProvided !== 'application/octet-stream' && cleanProvided.length > 0) {
    return cleanProvided
  }
  const dot = filename.lastIndexOf('.')
  if (dot >= 0) {
    const ext = filename.slice(dot).toLowerCase()
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!
  }
  return cleanProvided && cleanProvided.length > 0 ? cleanProvided : 'application/octet-stream'
}

/**
 * Wrap extracted document text in explicit untrusted-data framing for agent prompts & staging proposals.
 * Neutralizes any embedded closing tags so untrusted file content cannot escape the boundary.
 */
export function wrapUntrustedDocumentContent(
  text: string,
  meta: { documentId?: string; filename?: string; mimeType?: string } = {}
): string {
  const sanitized = text
    .replace(/<\/untrusted_document_content/gi, '&lt;/untrusted_document_content')
    .replace(/<untrusted_document_content/gi, '&lt;untrusted_document_content')
  const attrs: string[] = ['trust="untrusted"']
  if (meta.documentId) attrs.push(`document_id="${meta.documentId.replace(/"/g, '&quot;')}"`)
  if (meta.filename) attrs.push(`filename="${meta.filename.replace(/"/g, '&quot;')}"`)
  if (meta.mimeType) attrs.push(`mime_type="${meta.mimeType.replace(/"/g, '&quot;')}"`)
  return `<untrusted_document_content ${attrs.join(' ')}>\n${sanitized}\n</untrusted_document_content>`
}

function parseDelimitedText(input: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  return rows.filter((r) => r.some((cell) => cell.length > 0))
}

function flattenJsonSearchText(value: unknown, prefix = ''): string[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [prefix ? `${prefix}: ${String(value)}` : String(value)]
  }
  if (Array.isArray(value)) {
    const lines: string[] = []
    for (let i = 0; i < Math.min(value.length, 200); i += 1) {
      lines.push(...flattenJsonSearchText(value[i], prefix ? `${prefix}[${i}]` : `[${i}]`))
    }
    return lines
  }
  if (typeof value === 'object') {
    const lines: string[] = []
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      lines.push(...flattenJsonSearchText(v, prefix ? `${prefix}.${k}` : k))
    }
    return lines
  }
  return []
}

function parseImageMetadata(buffer: Buffer, mimeType: string): {
  width: number | null
  height: number | null
  format: string
  extraText?: string
} {
  if (mimeType === 'image/png' && buffer.length >= 24) {
    const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    if (isPng) {
      return {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
        format: 'png'
      }
    }
  }

  if (mimeType === 'image/gif' && buffer.length >= 10) {
    const header = buffer.subarray(0, 6).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') {
      return {
        width: buffer.readUInt16LE(6),
        height: buffer.readUInt16LE(8),
        format: 'gif'
      }
    }
  }

  if (mimeType === 'image/jpeg' && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1]!
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) {
        offset += 2
        continue
      }
      if (offset + 4 > buffer.length) break
      const segLen = buffer.readUInt16BE(offset + 2)
      if (segLen < 2) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && offset + 9 <= buffer.length) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
          format: 'jpeg'
        }
      }
      offset += 2 + segLen
    }
    return { width: null, height: null, format: 'jpeg' }
  }

  if (mimeType === 'image/webp' && buffer.length >= 30 && buffer.subarray(0, 4).toString('ascii') === 'RIFF') {
    const chunk = buffer.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const w = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16))
      const h = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16))
      return { width: w, height: h, format: 'webp' }
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      const w = buffer.readUInt16LE(26) & 0x3fff
      const h = buffer.readUInt16LE(28) & 0x3fff
      return { width: w, height: h, format: 'webp' }
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      const w = (bits & 0x3fff) + 1
      const h = ((bits >> 14) & 0x3fff) + 1
      return { width: w, height: h, format: 'webp' }
    }
  }

  if (mimeType === 'image/svg+xml') {
    const text = buffer.toString('utf8')
    const wMatch = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(text)
    const hMatch = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(text)
    const vbMatch = /\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i.exec(text)
    const width = wMatch ? Math.round(Number(wMatch[1])) : vbMatch ? Math.round(Number(vbMatch[1])) : null
    const height = hMatch ? Math.round(Number(hMatch[1])) : vbMatch ? Math.round(Number(vbMatch[2])) : null
    const textNodes = decodeXmlText(text.replace(/<script[\s\S]*?<\/script>/gi, ''))
    return { width, height, format: 'svg', extraText: textNodes }
  }

  return { width: null, height: null, format: mimeType.replace('image/', '') }
}

const MAX_PDF_PAGES = 250

function guardPdfFlateStreams(buffer: Buffer, limits: ZipSafetyLimits): void {
  const latin = buffer.toString('latin1')
  let searchPos = 0
  let totalDecompressed = 0

  while (searchPos < latin.length) {
    const streamIdx = latin.indexOf('stream', searchPos)
    if (streamIdx === -1) break
    const dictStart = Math.max(0, streamIdx - 512)
    const dictSlice = latin.slice(dictStart, streamIdx)

    let dataStart = streamIdx + 6
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2
    else if (latin[dataStart] === '\n') dataStart += 1
    else {
      searchPos = streamIdx + 6
      continue
    }

    const endStreamIdx = latin.indexOf('endstream', dataStart)
    if (endStreamIdx === -1) break

    let rawStream = buffer.subarray(dataStart, endStreamIdx)
    if (rawStream.length >= 2 && rawStream[rawStream.length - 2] === 0x0d && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 2)
    } else if (rawStream.length >= 1 && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 1)
    }

    if (/\/FlateDecode\b/.test(dictSlice)) {
      try {
        const inflated = inflateSync(rawStream, { maxOutputLength: limits.maxEntryUncompressedBytes })
        const ratio = inflated.length / Math.max(rawStream.length, 1)
        if (inflated.length > 64 * 1024 && ratio > limits.maxCompressionRatio) {
          throw new ExtractionSecurityError(
            'zip_bomb_detected',
            `PDF stream compression ratio ${ratio.toFixed(1)}x exceeds limit ${limits.maxCompressionRatio}x`
          )
        }
        totalDecompressed += inflated.length
        if (totalDecompressed > limits.maxTotalUncompressedBytes) {
          throw new ExtractionSecurityError('zip_bomb_detected', 'PDF stream exceeds decompressed size limit')
        }
      } catch (err) {
        if (err instanceof ExtractionSecurityError) throw err
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ExtractionSecurityError('zip_bomb_detected', 'PDF stream exceeds decompressed size limit')
        }
        // Chained filters such as /ASCII85Decode + /FlateDecode fail raw zlib; let pdfjs-dist handle them.
      }
    }

    searchPos = endStreamIdx + 9
  }
}

async function extractPdf(
  buffer: Buffer,
  limits: ZipSafetyLimits
): Promise<{ text: string; pageCount: number; title: string | null }> {
  guardPdfFlateStreams(buffer, limits)

  const maxChars = Math.min(limits.maxTotalUncompressedBytes, 2 * 1024 * 1024)
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false
  })

  try {
    const doc = await loadingTask.promise
    const pageCount = Math.max(1, doc.numPages)

    let title: string | null = null
    try {
      const meta = await doc.getMetadata()
      const info = meta?.info as Record<string, unknown> | undefined
      const rawTitle = typeof info?.Title === 'string' ? info.Title.trim() : ''
      if (rawTitle.length > 0) title = rawTitle
    } catch {
      // Metadata is optional
    }

    const pagesToExtract = Math.min(doc.numPages, MAX_PDF_PAGES)
    const pageTexts: string[] = []
    let totalChars = 0

    for (let pageNum = 1; pageNum <= pagesToExtract; pageNum += 1) {
      if (totalChars >= maxChars) break
      const page = await doc.getPage(pageNum)
      try {
        const textContent = await page.getTextContent()
        const lines: string[] = []
        let currentLine: string[] = []
        let prevY: number | null = null

        const flushLine = () => {
          const joined = currentLine.join(' ').replace(/\s+/g, ' ').trim()
          if (joined.length > 0) lines.push(joined)
          currentLine = []
        }

        for (const item of textContent.items) {
          if (!('str' in item) || typeof item.str !== 'string') continue
          const str = item.str
          const transform = Array.isArray(item.transform) ? item.transform : null
          const curY = transform && typeof transform[5] === 'number' ? transform[5] : null
          if (prevY !== null && curY !== null && Math.abs(curY - prevY) > 2 && currentLine.length > 0) {
            flushLine()
          }
          if (str.trim().length > 0) {
            currentLine.push(str.trim())
          }
          if (item.hasEOL) {
            flushLine()
            prevY = null
          } else if (curY !== null) {
            prevY = curY
          }
        }
        flushLine()

        const pageText = lines.join('\n').trim()
        if (pageText.length > 0) {
          const remaining = maxChars - totalChars
          const slice = pageText.length > remaining ? pageText.slice(0, remaining) : pageText
          pageTexts.push(slice)
          totalChars += slice.length
        }
      } finally {
        page.cleanup()
      }
    }

    return {
      text: pageTexts.join('\n\n').trim(),
      pageCount,
      title
    }
  } catch (err) {
    if (err instanceof ExtractionSecurityError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new ExtractionSecurityError('invalid_archive', `Invalid or unreadable PDF: ${message}`)
  } finally {
    await loadingTask.destroy().catch(() => {})
  }
}

export interface ZipEntry {
  name: string
  data: Buffer
}

/**
 * Strict ZIP central-directory parser using `node:zlib` with entry count,
 * individual/total uncompressed byte limits, compression ratio guard, and path traversal check.
 */
export function parseZipSafely(buffer: Buffer, limits: ZipSafetyLimits = DEFAULT_ZIP_LIMITS): Map<string, Buffer> {
  if (buffer.length < 22) {
    throw new ExtractionSecurityError('invalid_archive', 'ZIP archive is truncated')
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 64KB + 22 bytes
  const minOffset = Math.max(0, buffer.length - 65_557)
  let eocdOffset = -1
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new ExtractionSecurityError('invalid_archive', 'ZIP End of Central Directory not found')
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10)
  const cdSize = buffer.readUInt32LE(eocdOffset + 12)
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16)

  if (totalEntries > limits.maxEntries) {
    throw new ExtractionSecurityError(
      'zip_bomb_detected',
      `ZIP archive has ${totalEntries} entries, exceeding limit of ${limits.maxEntries}`
    )
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new ExtractionSecurityError('invalid_archive', 'ZIP Central Directory bounds exceed file length')
  }

  const entries = new Map<string, Buffer>()
  let cursor = cdOffset
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ExtractionSecurityError('invalid_archive', 'ZIP Central Directory header truncated')
    }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ExtractionSecurityError('invalid_archive', 'Invalid ZIP Central Directory signature')
    }

    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLen = buffer.readUInt16LE(cursor + 28)
    const extraLen = buffer.readUInt16LE(cursor + 30)
    const commentLen = buffer.readUInt16LE(cursor + 32)
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42)

    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd + extraLen + commentLen > buffer.length) {
      throw new ExtractionSecurityError('invalid_archive', 'ZIP Central Directory entry truncated')
    }

    const name = buffer.subarray(nameStart, nameEnd).toString('utf8')
    cursor = nameEnd + extraLen + commentLen

    if (name.includes('\0') || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
      throw new ExtractionSecurityError('invalid_archive', `Unsafe ZIP entry path: ${name}`)
    }
    if (name.endsWith('/')) continue

    if (uncompressedSize > limits.maxEntryUncompressedBytes) {
      throw new ExtractionSecurityError(
        'zip_bomb_detected',
        `ZIP entry "${name}" uncompressed size ${uncompressedSize} exceeds limit ${limits.maxEntryUncompressedBytes}`
      )
    }

    const declaredRatio = uncompressedSize / Math.max(compressedSize, 1)
    if (uncompressedSize > 64 * 1024 && declaredRatio > limits.maxCompressionRatio) {
      throw new ExtractionSecurityError(
        'zip_bomb_detected',
        `ZIP entry "${name}" compression ratio ${declaredRatio.toFixed(1)}x exceeds limit ${limits.maxCompressionRatio}x`
      )
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new ExtractionSecurityError('invalid_archive', `Invalid ZIP local file header for "${name}"`)
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) {
      throw new ExtractionSecurityError('invalid_archive', `ZIP entry "${name}" compressed payload truncated`)
    }

    const compressed = buffer.subarray(dataStart, dataEnd)
    let inflated: Buffer
    if (method === 0) {
      inflated = Buffer.from(compressed)
    } else if (method === 8) {
      try {
        inflated = inflateRawSync(compressed, { maxOutputLength: limits.maxEntryUncompressedBytes })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ExtractionSecurityError(
            'zip_bomb_detected',
            `ZIP entry "${name}" exceeded max uncompressed size during inflation`
          )
        }
        throw new ExtractionSecurityError('invalid_archive', `Failed to inflate ZIP entry "${name}"`)
      }
    } else {
      throw new ExtractionSecurityError('invalid_archive', `Unsupported ZIP compression method ${method} in "${name}"`)
    }

    if (inflated.length > limits.maxEntryUncompressedBytes) {
      throw new ExtractionSecurityError(
        'zip_bomb_detected',
        `ZIP entry "${name}" inflated size ${inflated.length} exceeds limit ${limits.maxEntryUncompressedBytes}`
      )
    }
    const actualRatio = inflated.length / Math.max(compressed.length, 1)
    if (inflated.length > 64 * 1024 && actualRatio > limits.maxCompressionRatio) {
      throw new ExtractionSecurityError(
        'zip_bomb_detected',
        `ZIP entry "${name}" actual compression ratio ${actualRatio.toFixed(1)}x exceeds limit ${limits.maxCompressionRatio}x`
      )
    }

    totalUncompressed += inflated.length
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      throw new ExtractionSecurityError(
        'zip_bomb_detected',
        `Total ZIP uncompressed size ${totalUncompressed} exceeds limit ${limits.maxTotalUncompressedBytes}`
      )
    }

    entries.set(name, inflated)
  }

  return entries
}

const MAX_XLSX_COLS = 256

function safeFromCodePoint(codePoint: number): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return ''
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return ''
  return String.fromCodePoint(codePoint)
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeFromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function decodeXmlText(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function extractXmlAttr(attrs: string, attrName: string): string | undefined {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs)
  if (!match) return undefined
  return decodeXmlEntities(match[1] ?? match[2] ?? '')
}

function extractDocxParagraphText(pXml: string, allowLineBreaks: boolean): string {
  const parts: string[] = []
  const tokenRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/?>/g
  let match: RegExpExecArray | null
  while ((match = tokenRegex.exec(pXml)) !== null) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]))
    } else if (match[2] === 'tab') {
      parts.push('\t')
    } else {
      parts.push(allowLineBreaks ? '\n' : ' ')
    }
  }
  const raw = parts.join('')
  if (!allowLineBreaks) {
    return raw.replace(/\s+/g, ' ').trim()
  }
  return raw
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}

function extractDocxTableMarkdown(tblXml: string): string {
  const tagRegex = /<\/?w:(tbl|tr|tc)(?=[>\s/])[^>]*>/g
  const rows: string[][] = []
  let tblDepth = 0
  let trDepth = 0
  let tcDepth = 0
  let currentRow: string[] | null = null
  let tcStart = -1
  let match: RegExpExecArray | null

  while ((match = tagRegex.exec(tblXml)) !== null) {
    const token = match[0]
    const tag = match[1]!
    const isClosing = token.startsWith('</')
    const isSelfClosing = !isClosing && token.endsWith('/>')
    if (isSelfClosing) continue

    if (tag === 'tbl') {
      tblDepth += isClosing ? -1 : 1
      continue
    }
    if (tblDepth !== 1) continue

    if (tag === 'tr') {
      if (!isClosing) {
        if (trDepth === 0) currentRow = []
        trDepth += 1
      } else if (trDepth > 0) {
        trDepth -= 1
        if (trDepth === 0 && currentRow && currentRow.some((cell) => cell.length > 0)) {
          rows.push(currentRow)
          currentRow = null
        }
      }
      continue
    }

    if (tag === 'tc' && trDepth === 1 && currentRow) {
      if (!isClosing) {
        if (tcDepth === 0) tcStart = match.index
        tcDepth += 1
      } else if (tcDepth > 0) {
        tcDepth -= 1
        if (tcDepth === 0 && tcStart >= 0) {
          const tcInner = tblXml.slice(tcStart, tagRegex.lastIndex)
          const cellParts: string[] = []
          const pRegex = /<w:p(?=[>\s])[^>]*>([\s\S]*?)<\/w:p>/g
          let pMatch: RegExpExecArray | null
          while ((pMatch = pRegex.exec(tcInner)) !== null) {
            const pText = extractDocxParagraphText(pMatch[1]!, false)
            if (pText.length > 0) cellParts.push(pText)
          }
          if (cellParts.length === 0) {
            const fallbackText = extractDocxParagraphText(tcInner, false)
            if (fallbackText.length > 0) cellParts.push(fallbackText)
          }
          currentRow.push(cellParts.join(' ').replace(/\s+/g, ' ').trim())
          tcStart = -1
        }
      }
    }
  }

  const colCount = Math.max(...rows.map((r) => r.length), 0)
  if (colCount === 0) return ''
  const padRow = (row: string[]) => Array.from({ length: colCount }, (_, i) => (row[i] ?? '').replace(/\|/g, '\\|'))
  const header = padRow(rows[0]!)
  return [
    `| ${header.join(' | ')} |`,
    `| ${Array(colCount).fill('---').join(' | ')} |`,
    ...rows.slice(1).map((row) => `| ${padRow(row).join(' | ')} |`)
  ].join('\n')
}

function extractDocxBlocks(xml: string): string[] {
  const blocks: string[] = []
  const tagRegex = /<\/?w:(p|tbl)(?=[>\s/])[^>]*>/g
  let tblDepth = 0
  let tblStart = -1
  let pDepth = 0
  let pStart = -1
  let match: RegExpExecArray | null

  while ((match = tagRegex.exec(xml)) !== null) {
    const token = match[0]
    const tag = match[1]!
    const isClosing = token.startsWith('</')
    const isSelfClosing = !isClosing && token.endsWith('/>')
    if (isSelfClosing) continue

    if (tag === 'tbl') {
      if (!isClosing) {
        if (tblDepth === 0) tblStart = match.index
        tblDepth += 1
      } else if (tblDepth > 0) {
        tblDepth -= 1
        if (tblDepth === 0 && tblStart >= 0) {
          const tableMd = extractDocxTableMarkdown(xml.slice(tblStart, tagRegex.lastIndex))
          if (tableMd.length > 0) blocks.push(tableMd)
          tblStart = -1
        }
      }
      continue
    }

    if (tblDepth > 0) continue

    if (!isClosing) {
      if (pDepth === 0) pStart = match.index
      pDepth += 1
    } else if (pDepth > 0) {
      pDepth -= 1
      if (pDepth === 0 && pStart >= 0) {
        const line = extractDocxParagraphText(xml.slice(pStart, tagRegex.lastIndex), true)
        if (line.length > 0) blocks.push(line)
        pStart = -1
      }
    }
  }

  return blocks
}

function sortNumberedPartPaths(paths: Iterable<string>, pattern: RegExp): string[] {
  return [...paths]
    .filter((k) => pattern.test(k))
    .sort((a, b) => Number(pattern.exec(a)![1]) - Number(pattern.exec(b)![1]))
}

function extractDocxFromZip(entries: Map<string, Buffer>): { text: string; paragraphs: string[] } {
  const docXml = entries.get('word/document.xml')?.toString('utf8')
  if (!docXml) {
    throw new ExtractionSecurityError('invalid_archive', 'DOCX archive missing word/document.xml')
  }

  const paragraphs: string[] = []
  for (const headerPath of sortNumberedPartPaths(entries.keys(), /^word\/header(\d+)\.xml$/)) {
    const headerXml = entries.get(headerPath)!.toString('utf8')
    paragraphs.push(...extractDocxBlocks(headerXml))
  }

  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(docXml)
  paragraphs.push(...extractDocxBlocks(bodyMatch ? bodyMatch[1]! : docXml))

  for (const footerPath of sortNumberedPartPaths(entries.keys(), /^word\/footer(\d+)\.xml$/)) {
    const footerXml = entries.get(footerPath)!.toString('utf8')
    paragraphs.push(...extractDocxBlocks(footerXml))
  }

  const footnotesXml = entries.get('word/footnotes.xml')?.toString('utf8')
  if (footnotesXml) {
    const fnRegex = /<w:footnote\b([^>]*)>([\s\S]*?)<\/w:footnote>/g
    let fnMatch: RegExpExecArray | null
    while ((fnMatch = fnRegex.exec(footnotesXml)) !== null) {
      const attrs = fnMatch[1]!
      const fnType = extractXmlAttr(attrs, 'w:type')
      if (fnType === 'separator' || fnType === 'continuationSeparator') continue
      const fnId = extractXmlAttr(attrs, 'w:id')
      const fnBlocks = extractDocxBlocks(fnMatch[2]!)
      if (fnBlocks.length === 0) continue
      const combined = fnBlocks.join(' ')
      paragraphs.push(fnId ? `[Footnote ${fnId}] ${combined}` : combined)
    }
  }

  return { text: paragraphs.join('\n\n'), paragraphs }
}

function parseXlsxColRef(ref: string | undefined): number | null {
  if (!ref) return null
  const match = /^([A-Za-z]+)\d+$/.exec(ref.trim())
  if (!match) return null
  const letters = match[1]!.toUpperCase()
  let col = 0
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  const zeroBased = col - 1
  return zeroBased >= 0 && zeroBased < MAX_XLSX_COLS ? zeroBased : null
}

function resolveXlsxSheets(entries: Map<string, Buffer>): Array<{ name: string; path: string }> {
  const relsXml = entries.get('xl/_rels/workbook.xml.rels')?.toString('utf8')
  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8')
  const relTargets = new Map<string, string>()

  if (relsXml) {
    const relRegex = /<Relationship\b([^>]*?)\/?>/g
    let relMatch: RegExpExecArray | null
    while ((relMatch = relRegex.exec(relsXml)) !== null) {
      const attrs = relMatch[1]!
      const id = extractXmlAttr(attrs, 'Id')
      const target = extractXmlAttr(attrs, 'Target')
      if (!id || !target) continue
      const cleaned = target.replace(/^\/+/, '').replace(/^(?:\.\.\/)+/, '')
      const fullPath = cleaned.startsWith('xl/') ? cleaned : `xl/${cleaned}`
      relTargets.set(id, fullPath)
    }
  }

  const resolved: Array<{ name: string; path: string }> = []
  const seenPaths = new Set<string>()
  if (workbookXml) {
    const sheetRegex = /<sheet\b([^>]*?)\/?>/g
    let sheetMatch: RegExpExecArray | null
    while ((sheetMatch = sheetRegex.exec(workbookXml)) !== null) {
      const attrs = sheetMatch[1]!
      const relId = extractXmlAttr(attrs, 'r:id') ?? extractXmlAttr(attrs, 'id')
      if (!relId) continue
      const targetPath = relTargets.get(relId)
      if (!targetPath || seenPaths.has(targetPath) || !entries.has(targetPath)) continue
      seenPaths.add(targetPath)
      const name = extractXmlAttr(attrs, 'name')?.trim() || `Sheet ${resolved.length + 1}`
      resolved.push({ name, path: targetPath })
    }
  }

  if (resolved.length > 0) return resolved

  return sortNumberedPartPaths(entries.keys(), /^xl\/worksheets\/sheet(\d+)\.xml$/).map((path, index) => ({
    name: `Sheet ${index + 1}`,
    path
  }))
}

function extractXlsxFromZip(entries: Map<string, Buffer>): {
  text: string
  sheets: Array<{ name: string; rows: string[][] }>
} {
  const sharedStrings: string[] = []
  const sstXml = entries.get('xl/sharedStrings.xml')?.toString('utf8')
  if (sstXml) {
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g
    let siMatch: RegExpExecArray | null
    while ((siMatch = siRegex.exec(sstXml)) !== null) {
      const siBody = siMatch[1]!.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '')
      const parts: string[] = []
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tMatch: RegExpExecArray | null
      while ((tMatch = tRegex.exec(siBody)) !== null) {
        parts.push(decodeXmlEntities(tMatch[1]!))
      }
      sharedStrings.push(parts.join(''))
    }
  }

  const sheetSpecs = resolveXlsxSheets(entries)
  if (sheetSpecs.length === 0) {
    throw new ExtractionSecurityError('invalid_archive', 'XLSX archive has no worksheets')
  }

  const sheets: Array<{ name: string; rows: string[][] }> = []
  const textParts: string[] = []

  for (const spec of sheetSpecs) {
    const xml = entries.get(spec.path)!.toString('utf8')
    const rows: string[][] = []
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rMatch: RegExpExecArray | null
    while ((rMatch = rowRegex.exec(xml)) !== null) {
      const cells: string[] = []
      let seqIdx = 0
      const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
      let cMatch: RegExpExecArray | null
      while ((cMatch = cellRegex.exec(rMatch[1]!)) !== null) {
        const attrs = cMatch[1]!
        const inner = cMatch[2] ?? ''
        const cellRef = extractXmlAttr(attrs, 'r')
        const cellType = extractXmlAttr(attrs, 't')
        const targetIdx = parseXlsxColRef(cellRef) ?? seqIdx
        seqIdx = Math.max(seqIdx + 1, targetIdx + 1)

        let value = ''
        if (cellType === 'inlineStr') {
          const isBody = inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '')
          const parts: string[] = []
          const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
          let tMatch: RegExpExecArray | null
          while ((tMatch = tRegex.exec(isBody)) !== null) {
            parts.push(decodeXmlEntities(tMatch[1]!))
          }
          value = parts.join('')
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]!) : ''
          if (cellType === 's' && rawVal.length > 0) {
            const idx = Number(rawVal)
            value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal
          } else if (cellType === 'b') {
            value = rawVal === '1' ? 'TRUE' : rawVal === '0' ? 'FALSE' : rawVal
          } else if (rawVal.length > 0) {
            value = rawVal
          } else {
            const fMatch = /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(inner)
            if (fMatch) {
              const formula = decodeXmlEntities(fMatch[1]!).trim()
              if (formula.length > 0) value = `=${formula}`
            }
          }
        }

        if (targetIdx >= 0 && targetIdx < MAX_XLSX_COLS) {
          cells[targetIdx] = value
        }
      }

      let lastNonEmpty = cells.length - 1
      while (lastNonEmpty >= 0 && (!cells[lastNonEmpty] || cells[lastNonEmpty]!.length === 0)) {
        lastNonEmpty -= 1
      }
      if (lastNonEmpty >= 0) {
        rows.push(Array.from({ length: lastNonEmpty + 1 }, (_, i) => cells[i] ?? ''))
      }
    }
    sheets.push({ name: spec.name, rows })
    textParts.push(`## ${spec.name}`, ...rows.map((r) => r.join('\t')))
  }

  return { text: textParts.join('\n'), sheets }
}

function extractPptxFromZip(entries: Map<string, Buffer>): {
  text: string
  slides: Array<{ slideNumber: number; lines: string[] }>
} {
  const slidePaths = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/.exec(a)![1])
      const nb = Number(/slide(\d+)\.xml$/.exec(b)![1])
      return na - nb
    })

  if (slidePaths.length === 0) {
    throw new ExtractionSecurityError('invalid_archive', 'PPTX archive has no slides')
  }

  const slides: Array<{ slideNumber: number; lines: string[] }> = []
  const textParts: string[] = []

  for (const path of slidePaths) {
    const slideNumber = Number(/slide(\d+)\.xml$/.exec(path)![1])
    const xml = entries.get(path)!.toString('utf8')
    const lines: string[] = []
    const pRegex = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
    let pMatch: RegExpExecArray | null
    while ((pMatch = pRegex.exec(xml)) !== null) {
      const runs: string[] = []
      const tRegex = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g
      let tMatch: RegExpExecArray | null
      while ((tMatch = tRegex.exec(pMatch[1]!)) !== null) {
        runs.push(decodeXmlEntities(tMatch[1]!))
      }
      const line = runs.join('').trim()
      if (line.length > 0) lines.push(line)
    }
    slides.push({ slideNumber, lines })
    textParts.push(`## Slide ${slideNumber}`, ...lines)
  }

  return { text: textParts.join('\n\n'), slides }
}

export async function extractDocumentContent(input: {
  buffer: Buffer
  mimeType?: string
  filename: string
  documentId?: string
  limits?: ZipSafetyLimits
}): Promise<ExtractedDocument> {
  const mimeType = inferMimeType(input.filename, input.mimeType)
  const limits = input.limits ?? DEFAULT_ZIP_LIMITS
  const frame = (text: string) =>
    wrapUntrustedDocumentContent(text, {
      documentId: input.documentId,
      filename: input.filename,
      mimeType
    })

  if (mimeType === 'text/markdown') {
    const text = input.buffer.toString('utf8')
    return {
      kind: 'markdown',
      mimeType,
      text,
      framedText: frame(text),
      preview: { kind: 'markdown', text },
      metadata: { byteSize: input.buffer.length, lineCount: text.split(/\r?\n/).length }
    }
  }

  if (mimeType === 'text/plain') {
    const text = input.buffer.toString('utf8')
    return {
      kind: 'text',
      mimeType,
      text,
      framedText: frame(text),
      preview: { kind: 'text', text },
      metadata: { byteSize: input.buffer.length, lineCount: text.split(/\r?\n/).length }
    }
  }

  if (mimeType === 'text/csv' || mimeType === 'text/tab-separated-values') {
    const raw = input.buffer.toString('utf8')
    const delimiter = mimeType === 'text/tab-separated-values' ? '\t' : ','
    const rows = parseDelimitedText(raw, delimiter)
    const headers = rows[0] ?? []
    const bodyRows = rows.slice(1)
    const text = rows.map((r) => r.join(' | ')).join('\n')
    return {
      kind: 'csv',
      mimeType,
      text,
      framedText: frame(text),
      preview: {
        kind: 'csv',
        headers,
        rows: bodyRows.slice(0, 200),
        totalRows: bodyRows.length
      },
      metadata: {
        byteSize: input.buffer.length,
        rowCount: bodyRows.length,
        columnCount: headers.length
      }
    }
  }

  if (mimeType === 'application/json') {
    const raw = input.buffer.toString('utf8')
    let parsed: unknown = null
    let formatted = raw
    let text = raw
    try {
      parsed = JSON.parse(raw)
      formatted = JSON.stringify(parsed, null, 2)
      const lines = flattenJsonSearchText(parsed)
      text = lines.length > 0 ? lines.join('\n') : formatted
    } catch {
      // Keep raw text when JSON is malformed
    }
    return {
      kind: 'json',
      mimeType,
      text,
      framedText: frame(formatted),
      preview: { kind: 'json', formatted, valid: parsed !== null },
      metadata: { byteSize: input.buffer.length, validJson: parsed !== null }
    }
  }

  if (mimeType.startsWith('image/')) {
    const img = parseImageMetadata(input.buffer, mimeType)
    const dims = img.width && img.height ? `${img.width}x${img.height}` : 'unknown dimensions'
    const summary = `Image ${input.filename} (${mimeType}, ${dims}, ${input.buffer.length} bytes)`
    const text = img.extraText ? `${summary}\n${img.extraText}` : summary
    return {
      kind: 'image',
      mimeType,
      text,
      framedText: frame(text),
      preview: {
        kind: 'image',
        width: img.width,
        height: img.height,
        format: img.format,
        byteSize: input.buffer.length
      },
      metadata: {
        byteSize: input.buffer.length,
        width: img.width,
        height: img.height,
        format: img.format
      }
    }
  }

  if (mimeType === 'application/pdf') {
    const pdf = await extractPdf(input.buffer, limits)
    const text = pdf.text || `PDF document ${input.filename} (${pdf.pageCount} page(s))`
    return {
      kind: 'pdf',
      mimeType,
      text,
      framedText: frame(text),
      preview: {
        kind: 'pdf',
        pageCount: pdf.pageCount,
        title: pdf.title,
        text: pdf.text
      },
      metadata: {
        byteSize: input.buffer.length,
        pageCount: pdf.pageCount,
        title: pdf.title
      }
    }
  }

  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const entries = parseZipSafely(input.buffer, limits)
    const docx = extractDocxFromZip(entries)
    return {
      kind: 'docx',
      mimeType,
      text: docx.text,
      framedText: frame(docx.text),
      preview: { kind: 'docx', paragraphs: docx.paragraphs, text: docx.text },
      metadata: { byteSize: input.buffer.length, paragraphCount: docx.paragraphs.length }
    }
  }

  if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    const entries = parseZipSafely(input.buffer, limits)
    const xlsx = extractXlsxFromZip(entries)
    return {
      kind: 'xlsx',
      mimeType,
      text: xlsx.text,
      framedText: frame(xlsx.text),
      preview: { kind: 'xlsx', sheets: xlsx.sheets, text: xlsx.text },
      metadata: { byteSize: input.buffer.length, sheetNames: xlsx.sheets.map((s) => s.name) }
    }
  }

  if (mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    const entries = parseZipSafely(input.buffer, limits)
    const pptx = extractPptxFromZip(entries)
    return {
      kind: 'pptx',
      mimeType,
      text: pptx.text,
      framedText: frame(pptx.text),
      preview: { kind: 'pptx', slides: pptx.slides, text: pptx.text },
      metadata: { byteSize: input.buffer.length, slideCount: pptx.slides.length }
    }
  }

  const fallbackText = `Binary file ${input.filename} (${mimeType}, ${input.buffer.length} bytes)`
  return {
    kind: 'binary',
    mimeType,
    text: fallbackText,
    framedText: frame(fallbackText),
    preview: { kind: 'binary', byteSize: input.buffer.length, mimeType },
    metadata: { byteSize: input.buffer.length }
  }
}
