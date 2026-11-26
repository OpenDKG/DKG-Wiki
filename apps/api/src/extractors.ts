// SPDX-License-Identifier: GPL-3.0-or-later
import { inflateRawSync, inflateSync } from 'node:zlib'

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

function decodePdfLiteralString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw[i + 1]
    if (next === undefined) break
    i += 1
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i += 1
    } else if (next >= '0' && next <= '7') {
      let oct = next
      for (let j = 0; j < 2 && i + 1 < raw.length; j += 1) {
        const d = raw[i + 1]!
        if (d >= '0' && d <= '7') {
          oct += d
          i += 1
        } else {
          break
        }
      }
      out += String.fromCharCode(parseInt(oct, 8))
    } else {
      out += next
    }
  }
  return out
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '')
  if (clean.length < 2) return ''
  const bytes: number[] = []
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const byte = parseInt(clean.slice(i, i + 2), 16)
    if (!Number.isNaN(byte)) bytes.push(byte)
  }
  const buf = Buffer.from(bytes)
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i]! << 8) | buf[i + 1]!)
    }
    return out
  }
  return buf.toString('latin1')
}

function extractPdfTextFromOperatorBlock(content: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < content.length) {
    const ch = content[i]!
    if (ch === '(') {
      let depth = 1
      let buf = ''
      i += 1
      while (i < content.length && depth > 0) {
        const cur = content[i]!
        if (cur === '\\') {
          buf += cur + (content[i + 1] ?? '')
          i += 2
          continue
        }
        if (cur === '(') depth += 1
        else if (cur === ')') {
          depth -= 1
          if (depth === 0) {
            i += 1
            break
          }
        }
        buf += cur
        i += 1
      }
      const decoded = decodePdfLiteralString(buf).trim()
      if (decoded.length > 0) tokens.push(decoded)
      continue
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const close = content.indexOf('>', i + 1)
      if (close > i + 1) {
        const decoded = decodePdfHexString(content.slice(i + 1, close)).trim()
        if (decoded.length > 0) tokens.push(decoded)
        i = close + 1
        continue
      }
    }
    i += 1
  }
  return tokens
}

function extractPdf(buffer: Buffer, limits: ZipSafetyLimits): { text: string; pageCount: number; title: string | null } {
  const latin = buffer.toString('latin1')
  const pageMatches = latin.match(/\/Type\s*\/Page\b/g)
  const pageCount = pageMatches ? pageMatches.length : 1

  const titleMatch = /\/Title\s*\(([^()\\]*(?:\\.[^()\\]*)*)\)/.exec(latin)
  const title = titleMatch ? decodePdfLiteralString(titleMatch[1]!).trim() || null : null

  const collected: string[] = []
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
    // Trim single trailing CRLF/LF before endstream if present
    if (rawStream.length >= 2 && rawStream[rawStream.length - 2] === 0x0d && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 2)
    } else if (rawStream.length >= 1 && rawStream[rawStream.length - 1] === 0x0a) {
      rawStream = rawStream.subarray(0, rawStream.length - 1)
    }

    let textCandidate = ''
    if (/\/FlateDecode\b/.test(dictSlice)) {
      try {
        const inflated = inflateSync(rawStream, { maxOutputLength: limits.maxEntryUncompressedBytes })
        totalDecompressed += inflated.length
        if (totalDecompressed > limits.maxTotalUncompressedBytes) {
          throw new ExtractionSecurityError('zip_bomb_detected', 'PDF stream exceeds decompressed size limit')
        }
        textCandidate = inflated.toString('latin1')
      } catch (err) {
        if (err instanceof ExtractionSecurityError) throw err
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ExtractionSecurityError('zip_bomb_detected', 'PDF stream exceeds decompressed size limit')
        }
        textCandidate = ''
      }
    } else {
      textCandidate = rawStream.toString('latin1')
    }

    // Extract text inside BT ... ET blocks, or fallback to literal strings if stream has Tj/TJ
    if (/\bBT\b/.test(textCandidate) || /\bTj\b|\bTJ\b/.test(textCandidate)) {
      const btRegex = /\bBT\b([\s\S]*?)\bET\b/g
      let matchedBlock = false
      let match: RegExpExecArray | null
      while ((match = btRegex.exec(textCandidate)) !== null) {
        matchedBlock = true
        const toks = extractPdfTextFromOperatorBlock(match[1]!)
        if (toks.length > 0) collected.push(toks.join(' '))
      }
      if (!matchedBlock) {
        const toks = extractPdfTextFromOperatorBlock(textCandidate)
        if (toks.length > 0) collected.push(toks.join(' '))
      }
    }

    searchPos = endStreamIdx + 9
  }

  // Fallback for uncompressed simple PDFs where BT..ET is directly in body
  if (collected.length === 0) {
    const btRegex = /\bBT\b([\s\S]*?)\bET\b/g
    let match: RegExpExecArray | null
    while ((match = btRegex.exec(latin)) !== null) {
      const toks = extractPdfTextFromOperatorBlock(match[1]!)
      if (toks.length > 0) collected.push(toks.join(' '))
    }
  }

  return {
    text: collected.join('\n').trim(),
    pageCount,
    title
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

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function decodeXmlText(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function extractDocxFromZip(entries: Map<string, Buffer>): { text: string; paragraphs: string[] } {
  const docXml = entries.get('word/document.xml')?.toString('utf8')
  if (!docXml) {
    throw new ExtractionSecurityError('invalid_archive', 'DOCX archive missing word/document.xml')
  }

  const paragraphs: string[] = []
  const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g
  let pMatch: RegExpExecArray | null
  while ((pMatch = pRegex.exec(docXml)) !== null) {
    const runs: string[] = []
    const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g
    let tMatch: RegExpExecArray | null
    while ((tMatch = tRegex.exec(pMatch[1]!)) !== null) {
      runs.push(decodeXmlEntities(tMatch[1]!))
    }
    const line = runs.join('').trim()
    if (line.length > 0) paragraphs.push(line)
  }

  return { text: paragraphs.join('\n\n'), paragraphs }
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
      const parts: string[] = []
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g
      let tMatch: RegExpExecArray | null
      while ((tMatch = tRegex.exec(siMatch[1]!)) !== null) {
        parts.push(decodeXmlEntities(tMatch[1]!))
      }
      sharedStrings.push(parts.join(''))
    }
  }

  const sheetPaths = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => {
      const na = Number(/sheet(\d+)\.xml$/.exec(a)![1])
      const nb = Number(/sheet(\d+)\.xml$/.exec(b)![1])
      return na - nb
    })

  if (sheetPaths.length === 0) {
    throw new ExtractionSecurityError('invalid_archive', 'XLSX archive has no worksheets')
  }

  const sheets: Array<{ name: string; rows: string[][] }> = []
  const textParts: string[] = []

  for (let i = 0; i < sheetPaths.length; i += 1) {
    const path = sheetPaths[i]!
    const xml = entries.get(path)!.toString('utf8')
    const rows: string[][] = []
    const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g
    let rMatch: RegExpExecArray | null
    while ((rMatch = rowRegex.exec(xml)) !== null) {
      const cells: string[] = []
      const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g
      let cMatch: RegExpExecArray | null
      while ((cMatch = cellRegex.exec(rMatch[1]!)) !== null) {
        const attrs = cMatch[1]!
        const inner = cMatch[2]!
        const typeMatch = /\bt="([^"]+)"/.exec(attrs)
        const cellType = typeMatch?.[1]
        if (cellType === 'inlineStr') {
          const tMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner)
          cells.push(tMatch ? decodeXmlEntities(tMatch[1]!) : '')
        } else {
          const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]!) : ''
          if (cellType === 's') {
            const idx = Number(rawVal)
            cells.push(Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal)
          } else {
            cells.push(rawVal)
          }
        }
      }
      if (cells.some((c) => c.length > 0)) rows.push(cells)
    }
    const name = `Sheet ${i + 1}`
    sheets.push({ name, rows })
    textParts.push(`## ${name}`, ...rows.map((r) => r.join('\t')))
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

export function extractDocumentContent(input: {
  buffer: Buffer
  mimeType?: string
  filename: string
  documentId?: string
  limits?: ZipSafetyLimits
}): ExtractedDocument {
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
    const pdf = extractPdf(input.buffer, limits)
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
