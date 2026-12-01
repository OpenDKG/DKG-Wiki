// SPDX-License-Identifier: GPL-3.0-or-later
import type { AnnotationItem } from '../api/types'

/** Check whether a link URL uses a safe scheme (excludes javascript:, data:, vbscript:, etc.). */
export function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#')
  )
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function inlineMarkdownToHtml(text: string): string {
  const tokens: string[] = []
  const stash = (html: string) => {
    const token = `\u0000TOK${tokens.length}\u0000`
    tokens.push(html)
    return token
  }

  // 1. Stash inline code spans and [[entity]] wiki links before formatting emphasis
  let working = text.replace(/`([^`\n]+)`/g, (_, code: string) => stash(`<code>${escapeHtml(code)}</code>`))
  working = working.replace(/\[\[([^\]\n]+)\]\]/g, (_, target: string) => stash(`[[${escapeHtml(target.trim())}]]`))
  working = working.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (full, label: string, url: string) => {
    const trimmed = url.trim()
    if (!isSafeHref(trimmed)) return stash(escapeHtml(full))
    return stash(
      `<a href="${escapeHtml(trimmed)}"${
        trimmed.startsWith('http') ? ' target="_blank" rel="noopener noreferrer"' : ''
      }>${escapeHtml(label)}</a>`
    )
  })

  working = escapeHtml(working)
  working = working.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  working = working.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  working = working.replace(/~~([^~\n]+)~~/g, '<s>$1</s>')

  return working.replace(/\u0000TOK(\d+)\u0000/g, (_, idx: string) => tokens[Number(idx)] ?? '')
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|')
  return cells.length > 0 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c))
}

function splitPipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

/**
 * Convert canonical GFM/Wiki Markdown into clean HTML suitable for TipTap editors.
 * Keeps `[[entity]]` tokens intact and drops unsafe link protocols.
 */
export function markdownToTipTapHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === '') {
      i += 1
      continue
    }

    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push('<hr />')
      i += 1
      continue
    }

    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim().replace(/[^a-zA-Z0-9_-]/g, '')
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      const classAttr = lang ? ` class="language-${lang}"` : ''
      blocks.push(`<pre><code${classAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const level = heading[1]!.length
      blocks.push(`<h${level}>${inlineMarkdownToHtml(heading[2]!)}</h${level}>`)
      i += 1
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitPipeRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(splitPipeRow(lines[i]!))
        i += 1
      }
      const headHtml = `<thead><tr>${headers
        .map((h) => `<th><p>${inlineMarkdownToHtml(h)}</p></th>`)
        .join('')}</tr></thead>`
      const bodyHtml = rows.length
        ? `<tbody>${rows
            .map(
              (r) =>
                `<tr>${headers
                  .map((_, colIdx) => `<td><p>${inlineMarkdownToHtml(r[colIdx] ?? '')}</p></td>`)
                  .join('')}</tr>`
            )
            .join('')}</tbody>`
        : ''
      blocks.push(`<table>${headHtml}${bodyHtml}</table>`)
      continue
    }

    if (line.trimStart().startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trimStart().startsWith('>')) {
        quoteLines.push(lines[i]!.trimStart().replace(/^>\s?/, ''))
        i += 1
      }
      blocks.push(
        `<blockquote>${quoteLines.map((ql) => `<p>${inlineMarkdownToHtml(ql)}</p>`).join('')}</blockquote>`
      )
      continue
    }

    if (/^\s*[-*]\s+\[( |x|X)\]\s+/.test(line)) {
      const items: { checked: boolean; text: string }[] = []
      while (i < lines.length && /^\s*[-*]\s+\[( |x|X)\]\s+/.test(lines[i]!)) {
        const m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(lines[i]!)!
        items.push({ checked: m[1]!.toLowerCase() === 'x', text: m[2]! })
        i += 1
      }
      blocks.push(
        `<ul data-type="taskList">${items
          .map(
            (item) =>
              `<li data-type="taskItem" data-checked="${item.checked ? 'true' : 'false'}"><p>${inlineMarkdownToHtml(
                item.text
              )}</p></li>`
          )
          .join('')}</ul>`
      )
      continue
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (
        i < lines.length &&
        /^\s*[-*]\s+/.test(lines[i]!) &&
        !/^\s*[-*]\s+\[( |x|X)\]\s+/.test(lines[i]!)
      ) {
        items.push(lines[i]!.replace(/^\s*[-*]\s+/, ''))
        i += 1
      }
      blocks.push(`<ul>${items.map((item) => `<li><p>${inlineMarkdownToHtml(item)}</p></li>`).join('')}</ul>`)
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      blocks.push(`<ol>${items.map((item) => `<li><p>${inlineMarkdownToHtml(item)}</p></li>`).join('')}</ol>`)
      continue
    }

    const paraLines: string[] = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.trimStart().startsWith('```') &&
      !/^(#{1,6})\s+/.test(lines[i]!) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]!) &&
      !lines[i]!.trimStart().startsWith('>') &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!)
      i += 1
    }
    blocks.push(`<p>${inlineMarkdownToHtml(paraLines.join(' '))}</p>`)
  }

  return blocks.length > 0 ? blocks.join('') : '<p></p>'
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === 3) {
    return node.textContent ?? ''
  }
  if (node.nodeType !== 1) return ''
  const el = node as Element
  const tag = el.tagName.toLowerCase()
  const children = () => Array.from(el.childNodes).map(serializeInlineNode).join('')

  if (tag === 'br') return '\n'
  if (tag === 'code') return `\`${children()}\``
  if (tag === 'strong' || tag === 'b') {
    const inner = children()
    return inner ? `**${inner}**` : ''
  }
  if (tag === 'em' || tag === 'i') {
    const inner = children()
    return inner ? `*${inner}*` : ''
  }
  if (tag === 's' || tag === 'del' || tag === 'strike') {
    const inner = children()
    return inner ? `~~${inner}~~` : ''
  }
  if (tag === 'mark') {
    // Strip highlight markup cleanly so annotation spans do not alter Markdown source
    return children()
  }
  if (tag === 'a') {
    const href = el.getAttribute('href') ?? ''
    const inner = children() || href
    if (!href || !isSafeHref(href)) return inner
    return `[${inner}](${href})`
  }
  return children()
}

function serializeInlineChildren(el: Element): string {
  return Array.from(el.childNodes).map(serializeInlineNode).join('')
}

function serializeListItemText(li: Element): string {
  const parts: string[] = []
  for (const child of Array.from(li.childNodes)) {
    if (child.nodeType === 1) {
      const cTag = (child as Element).tagName.toLowerCase()
      if (cTag === 'label') continue
      if (cTag === 'p' || cTag === 'div') {
        parts.push(serializeInlineChildren(child as Element))
        continue
      }
      if (cTag === 'ul' || cTag === 'ol') continue
    }
    parts.push(serializeInlineNode(child))
  }
  return parts.join(' ').trim()
}

function serializeTable(table: Element): string {
  const rows: { cells: string[]; isHeader: boolean }[] = []
  const trs = Array.from(table.querySelectorAll('tr'))
  for (const tr of trs) {
    const cellEls = Array.from(tr.children).filter((c) => {
      const t = c.tagName.toLowerCase()
      return t === 'th' || t === 'td'
    })
    if (cellEls.length === 0) continue
    const isHeader = cellEls.every((c) => c.tagName.toLowerCase() === 'th')
    const cells = cellEls.map((c) => serializeInlineChildren(c).replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|').trim())
    rows.push({ cells, isHeader })
  }
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => r.cells.length))
  const pad = (cells: string[]) => Array.from({ length: colCount }, (_, idx) => cells[idx] ?? '').join(' | ')
  const header = rows[0]!
  const body = rows.slice(1)
  const sep = Array.from({ length: colCount }, () => '---').join(' | ')
  return [
    `| ${pad(header.cells)} |`,
    `| ${sep} |`,
    ...body.map((r) => `| ${pad(r.cells)} |`)
  ].join('\n')
}

function serializeBlockNode(node: Node): string | null {
  if (node.nodeType === 3) {
    const text = (node.textContent ?? '').trim()
    return text.length > 0 ? text : null
  }
  if (node.nodeType !== 1) return null
  const el = node as Element
  const tag = el.tagName.toLowerCase()

  if (tag === 'hr') return '---'

  if (/^h([1-6])$/.test(tag)) {
    const level = Number(tag[1])
    return `${'#'.repeat(level)} ${serializeInlineChildren(el).trim()}`
  }

  if (tag === 'pre') {
    const codeEl = el.querySelector('code')
    const cls = codeEl?.getAttribute('class') ?? ''
    const langMatch = /language-([a-zA-Z0-9_-]+)/.exec(cls)
    const lang = langMatch ? langMatch[1]! : ''
    const codeText = (codeEl ? codeEl.textContent : el.textContent) ?? ''
    return `\`\`\`${lang}\n${codeText.replace(/\n$/, '')}\n\`\`\``
  }

  if (tag === 'blockquote') {
    const innerBlocks = Array.from(el.childNodes)
      .map(serializeBlockNode)
      .filter((s): s is string => s !== null && s.length > 0)
    const lines = innerBlocks.flatMap((b) => b.split('\n'))
    return lines.length > 0 ? lines.map((l) => `> ${l}`).join('\n') : '> '
  }

  if (tag === 'ul') {
    const isTaskList = el.getAttribute('data-type') === 'taskList'
    const items = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === 'li')
    return items
      .map((li) => {
        if (isTaskList || li.getAttribute('data-type') === 'taskItem') {
          const checked = li.getAttribute('data-checked') === 'true'
          return `- [${checked ? 'x' : ' '}] ${serializeListItemText(li)}`
        }
        return `- ${serializeListItemText(li)}`
      })
      .join('\n')
  }

  if (tag === 'ol') {
    const items = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === 'li')
    return items.map((li, idx) => `${idx + 1}. ${serializeListItemText(li)}`).join('\n')
  }

  if (tag === 'table') {
    return serializeTable(el)
  }

  if (tag === 'div' && el.classList.contains('tableWrapper')) {
    const table = el.querySelector('table')
    return table ? serializeTable(table) : null
  }

  if (tag === 'p') {
    return serializeInlineChildren(el)
  }

  const fallback = serializeInlineChildren(el).trim()
  return fallback.length > 0 ? fallback : null
}

/**
 * Convert TipTap HTML back to canonical GFM/Wiki Markdown, preserving links, lists,
 * checklists, tables, blockquotes/callouts, fenced code, and `[[entity]]` tokens.
 */
export function tipTapHtmlToMarkdown(html: string): string {
  if (!html || html.trim() === '' || html === '<p></p>') return ''
  if (typeof DOMParser === 'undefined') {
    return html.replace(/<[^>]+>/g, '').trim()
  }
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const parts: string[] = []
  for (const child of Array.from(doc.body.childNodes)) {
    const serialized = serializeBlockNode(child)
    if (serialized !== null) parts.push(serialized)
  }
  return parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}

export interface AnnotationAnchorMatch {
  annotation: AnnotationItem
  quote: string
}

/** Normalize annotations with non-empty anchor quotes, sorted longest-first for deterministic matching. */
export function collectAnchoredAnnotations(annotations?: AnnotationItem[]): AnnotationAnchorMatch[] {
  if (!annotations || annotations.length === 0) return []
  return annotations
    .map((annotation) => ({
      annotation,
      quote: typeof annotation.meta.anchorQuote === 'string' ? annotation.meta.anchorQuote.trim() : ''
    }))
    .filter((item) => item.quote.length > 0)
    .sort((a, b) => b.quote.length - a.quote.length)
}
