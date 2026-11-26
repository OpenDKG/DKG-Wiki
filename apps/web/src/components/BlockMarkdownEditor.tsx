// SPDX-License-Identifier: GPL-3.0-or-later
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent
} from 'react'
import type { NodeEnvelope } from '../api/types'

export type EditorMode = 'edit' | 'split' | 'preview'

export interface TextSelectionInfo {
  quote: string
  lineStart: number
  lineEnd: number
}

interface BlockMarkdownEditorProps {
  value: string
  onChange: (value: string) => void
  nodes?: NodeEnvelope[]
  onSearchNodes?: (query: string) => Promise<NodeEnvelope[]>
  onOpenWikiLink?: (key: string) => void
  onSelectionInfo?: (selection: TextSelectionInfo) => void
  defaultMode?: EditorMode
  placeholder?: string
  rows?: number
}

interface SlashCommand {
  id: string
  label: string
  description: string
  snippet: string
  opensEntityMenu?: boolean
}

const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'heading', label: 'Insert Heading', description: 'Section heading (H2)', snippet: '## ' },
  { id: 'checklist', label: 'Checklist', description: 'Task checkbox item', snippet: '- [ ] ' },
  { id: 'code', label: 'Code Block', description: 'Fenced code block', snippet: '```\n\n```' },
  { id: 'callout', label: 'Callout', description: 'Note callout block', snippet: '> [!NOTE]\n> ' },
  {
    id: 'table',
    label: 'Table',
    description: '2-column Markdown table',
    snippet: '| Column 1 | Column 2 |\n| --- | --- |\n| Value 1 | Value 2 |'
  },
  {
    id: 'link',
    label: 'Page Link',
    description: 'Link to a workspace entity [[key]]',
    snippet: '[[',
    opensEntityMenu: true
  }
]

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim()
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#')
  )
}

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
  onOpenWikiLink?: (key: string) => void
): ReactNode[] {
  const tokens: ReactNode[] = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\)|\[\[[^\]\n]+\]\])/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let idx = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    const k = `${keyPrefix}-${idx++}`

    if (token.startsWith('`') && token.endsWith('`')) {
      tokens.push(
        <code
          key={k}
          className="px-1 py-0.5 rounded font-mono text-xs"
          style={{ backgroundColor: 'var(--surface-1)', border: '1px solid var(--border)' }}
        >
          {token.slice(1, -1)}
        </code>
      )
    } else if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push(<strong key={k}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('*') && token.endsWith('*')) {
      tokens.push(<em key={k}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith('[[') && token.endsWith(']]')) {
      const targetKey = token.slice(2, -2).trim()
      tokens.push(
        <button
          key={k}
          type="button"
          onClick={() => onOpenWikiLink?.(targetKey)}
          className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-mono cursor-pointer underline"
          style={{ backgroundColor: 'var(--surface-1)', color: 'var(--accent)' }}
        >
          [[{targetKey}]]
        </button>
      )
    } else if (token.startsWith('[')) {
      const sep = token.indexOf('](')
      const label = token.slice(1, sep)
      const url = token.slice(sep + 2, -1)
      if (isSafeHref(url)) {
        tokens.push(
          <a
            key={k}
            href={url}
            target={url.startsWith('http') ? '_blank' : undefined}
            rel={url.startsWith('http') ? 'noopener noreferrer' : undefined}
            className="underline"
            style={{ color: 'var(--accent)' }}
          >
            {label}
          </a>
        )
      } else {
        tokens.push(token)
      }
    }

    lastIndex = match.index + token.length
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex))
  }
  return tokens
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
  return cells.length > 0 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c))
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

export function MarkdownPreview({
  content,
  onOpenWikiLink
}: {
  content: string
  onOpenWikiLink?: (key: string) => void
}) {
  const lines = content.split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let blockKey = 0

  while (i < lines.length) {
    const line = lines[i]!

    if (line.trim() === '') {
      i += 1
      continue
    }

    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(
        <pre
          key={`b-${blockKey++}`}
          className="rounded-[6px] border p-3 text-xs font-mono overflow-x-auto"
          style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)' }}
        >
          {lang && (
            <div className="text-[10px] uppercase mb-1" style={{ color: 'var(--text-disabled)' }}>
              {lang}
            </div>
          )}
          <code>{codeLines.join('\n')}</code>
        </pre>
      )
      continue
    }

    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line)
    if (headingMatch) {
      const level = headingMatch[1]!.length
      const text = headingMatch[2]!
      const k = `b-${blockKey++}`
      const inner = renderInlineMarkdown(text, k, onOpenWikiLink)
      if (level === 1) {
        blocks.push(
          <h1 key={k} className="text-xl font-bold mt-2">
            {inner}
          </h1>
        )
      } else if (level === 2) {
        blocks.push(
          <h2 key={k} className="text-lg font-semibold mt-2">
            {inner}
          </h2>
        )
      } else if (level === 3) {
        blocks.push(
          <h3 key={k} className="text-base font-semibold mt-1">
            {inner}
          </h3>
        )
      } else {
        blocks.push(
          <h4 key={k} className="text-sm font-semibold mt-1">
            {inner}
          </h4>
        )
      }
      i += 1
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(splitTableRow(lines[i]!))
        i += 1
      }
      const k = `b-${blockKey++}`
      blocks.push(
        <div key={k} className="overflow-x-auto">
          <table className="w-full text-xs border-collapse border" style={{ borderColor: 'var(--border)' }}>
            <thead>
              <tr style={{ backgroundColor: 'var(--surface-1)' }}>
                {headers.map((h, colIdx) => (
                  <th
                    key={colIdx}
                    className="border px-2 py-1 text-left font-semibold"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    {renderInlineMarkdown(h, `${k}-h-${colIdx}`, onOpenWikiLink)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {headers.map((_, colIdx) => (
                    <td key={colIdx} className="border px-2 py-1" style={{ borderColor: 'var(--border)' }}>
                      {renderInlineMarkdown(row[colIdx] ?? '', `${k}-r-${rowIdx}-${colIdx}`, onOpenWikiLink)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    if (line.trimStart().startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trimStart().startsWith('>')) {
        quoteLines.push(lines[i]!.trimStart().replace(/^>\s?/, ''))
        i += 1
      }
      const k = `b-${blockKey++}`
      const calloutMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(quoteLines[0] ?? '')
      if (calloutMatch) {
        const kind = calloutMatch[1]!.toUpperCase()
        const rest = quoteLines.slice(1)
        blocks.push(
          <div
            key={k}
            className="rounded-[6px] border-l-4 px-3 py-2 text-xs space-y-1"
            style={{
              borderColor: kind === 'WARNING' || kind === 'CAUTION' ? 'var(--warning)' : 'var(--accent)',
              backgroundColor: 'var(--surface-1)'
            }}
          >
            <div className="font-semibold uppercase tracking-wide text-[11px]">{kind}</div>
            {rest.map((ql, idx) => (
              <p key={idx}>{renderInlineMarkdown(ql, `${k}-${idx}`, onOpenWikiLink)}</p>
            ))}
          </div>
        )
      } else {
        blocks.push(
          <blockquote
            key={k}
            className="border-l-2 pl-3 py-0.5 text-sm space-y-1"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            {quoteLines.map((ql, idx) => (
              <p key={idx}>{renderInlineMarkdown(ql, `${k}-${idx}`, onOpenWikiLink)}</p>
            ))}
          </blockquote>
        )
      }
      continue
    }

    if (/^\s*[-*]\s+\[( |x|X)\]\s+/.test(line)) {
      const items: { checked: boolean; text: string }[] = []
      while (i < lines.length && /^\s*[-*]\s+\[( |x|X)\]\s+/.test(lines[i]!)) {
        const m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(lines[i]!)!
        items.push({ checked: m[1]!.toLowerCase() === 'x', text: m[2]! })
        i += 1
      }
      const k = `b-${blockKey++}`
      blocks.push(
        <ul key={k} className="space-y-1 text-sm">
          {items.map((item, idx) => (
            <li key={idx} className="flex items-center gap-2">
              <input type="checkbox" readOnly checked={item.checked} aria-label={item.text} />
              <span className={item.checked ? 'line-through opacity-75' : ''}>
                {renderInlineMarkdown(item.text, `${k}-${idx}`, onOpenWikiLink)}
              </span>
            </li>
          ))}
        </ul>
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
      const k = `b-${blockKey++}`
      blocks.push(
        <ul key={k} className="list-disc pl-5 space-y-1 text-sm">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item, `${k}-${idx}`, onOpenWikiLink)}</li>
          ))}
        </ul>
      )
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      const k = `b-${blockKey++}`
      blocks.push(
        <ol key={k} className="list-decimal pl-5 space-y-1 text-sm">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item, `${k}-${idx}`, onOpenWikiLink)}</li>
          ))}
        </ol>
      )
      continue
    }

    const paraLines: string[] = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.trimStart().startsWith('```') &&
      !/^(#{1,4})\s+/.test(lines[i]!) &&
      !lines[i]!.trimStart().startsWith('>') &&
      !/^\s*[-*]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!)
      i += 1
    }
    const k = `b-${blockKey++}`
    blocks.push(
      <p key={k} className="text-sm leading-relaxed">
        {renderInlineMarkdown(paraLines.join(' '), k, onOpenWikiLink)}
      </p>
    )
  }

  return (
    <div
      data-testid="markdown-preview"
      className="rounded-[6px] border p-3 space-y-2 min-h-[260px] overflow-y-auto"
      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
    >
      {blocks.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
          Nothing to preview yet.
        </p>
      ) : (
        blocks
      )}
    </div>
  )
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1
  }
  return line
}

export function BlockMarkdownEditor(props: BlockMarkdownEditorProps) {
  const [mode, setMode] = useState<EditorMode>(props.defaultMode ?? 'edit')
  const [cursorPos, setCursorPos] = useState<number>(props.value.length)
  const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null)
  const [entityDismissedAt, setEntityDismissedAt] = useState<number | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [entityIndex, setEntityIndex] = useState(0)
  const [remoteNodes, setRemoteNodes] = useState<NodeEnvelope[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const slashMatch = useMemo(() => {
    const before = props.value.slice(0, cursorPos)
    const lineStart = before.lastIndexOf('\n') + 1
    const lineText = before.slice(lineStart)
    const match = /^\s*\/([^\s]*)$/.exec(lineText)
    if (!match) return null
    const slashOffset = lineStart + lineText.indexOf('/')
    if (slashDismissedAt === slashOffset) return null
    return { query: match[1]!.toLowerCase(), replaceFrom: slashOffset, replaceTo: cursorPos }
  }, [props.value, cursorPos, slashDismissedAt])

  const filteredSlashCommands = useMemo(() => {
    if (!slashMatch) return []
    if (!slashMatch.query) return SLASH_COMMANDS
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(slashMatch.query) ||
        cmd.id.toLowerCase().includes(slashMatch.query)
    )
  }, [slashMatch])

  const entityMatch = useMemo(() => {
    const before = props.value.slice(0, cursorPos)
    const match = /\[\[([^\]\n]*)$/.exec(before)
    if (!match) return null
    const startOffset = before.length - match[0].length
    if (entityDismissedAt === startOffset) return null
    return { query: match[1]!, replaceFrom: startOffset, replaceTo: cursorPos }
  }, [props.value, cursorPos, entityDismissedAt])

  useEffect(() => {
    if (!entityMatch || !props.onSearchNodes) {
      setRemoteNodes([])
      return
    }
    const q = entityMatch.query.trim()
    if (!q) {
      setRemoteNodes([])
      return
    }
    let cancelled = false
    void props
      .onSearchNodes(q)
      .then((hits) => {
        if (!cancelled) setRemoteNodes(hits)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [entityMatch, props.onSearchNodes])

  const entitySuggestions = useMemo(() => {
    if (!entityMatch) return []
    const q = entityMatch.query.trim().toLowerCase()
    const merged = new Map<string, NodeEnvelope>()
    for (const node of props.nodes ?? []) {
      if (node.deletedAt === null) merged.set(node.id, node)
    }
    for (const node of remoteNodes) {
      if (node.deletedAt === null) merged.set(node.id, node)
    }
    const list = Array.from(merged.values())
    const filtered = q
      ? list.filter(
          (node) => node.title.toLowerCase().includes(q) || node.key.toLowerCase().includes(q)
        )
      : list
    return filtered.slice(0, 8)
  }, [entityMatch, props.nodes, remoteNodes])

  useEffect(() => {
    setSlashIndex(0)
  }, [slashMatch?.query])

  useEffect(() => {
    setEntityIndex(0)
  }, [entityMatch?.query])

  const updateTextAndCursor = (nextValue: string, nextCursor: number) => {
    props.onChange(nextValue)
    setCursorPos(nextCursor)
    setSlashDismissedAt(null)
    setEntityDismissedAt(null)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (el) {
          el.focus()
          el.setSelectionRange(nextCursor, nextCursor)
        }
      })
    }
  }

  const getSelectionRange = (): { start: number; end: number } => {
    const el = textareaRef.current
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      return { start: el.selectionStart, end: el.selectionEnd }
    }
    return { start: props.value.length, end: props.value.length }
  }

  const prefixLine = (prefix: string) => {
    const { start } = getSelectionRange()
    const lineStart = props.value.lastIndexOf('\n', Math.max(0, start - 1)) + 1
    const lineEndIdx = props.value.indexOf('\n', start)
    const lineEnd = lineEndIdx === -1 ? props.value.length : lineEndIdx
    const existingLine = props.value.slice(lineStart, lineEnd)
    const cleaned =
      prefix.startsWith('#') ? existingLine.replace(/^#{1,6}\s+/, '') : existingLine
    const nextLine = `${prefix}${cleaned}`
    const nextValue = props.value.slice(0, lineStart) + nextLine + props.value.slice(lineEnd)
    updateTextAndCursor(nextValue, lineStart + nextLine.length)
  }

  const wrapSelection = (before: string, after: string, fallback: string) => {
    const { start, end } = getSelectionRange()
    const selected = props.value.slice(start, end) || fallback
    const inserted = `${before}${selected}${after}`
    const nextValue = props.value.slice(0, start) + inserted + props.value.slice(end)
    updateTextAndCursor(nextValue, start + inserted.length)
  }

  const insertBlock = (snippet: string) => {
    const { start, end } = getSelectionRange()
    const needsLeadingNewline = start > 0 && props.value[start - 1] !== '\n'
    const prefix = needsLeadingNewline ? '\n' : ''
    const inserted = `${prefix}${snippet}`
    const nextValue = props.value.slice(0, start) + inserted + props.value.slice(end)
    updateTextAndCursor(nextValue, start + inserted.length)
  }

  const applySlashCommand = (cmd: SlashCommand) => {
    if (!slashMatch) return
    const nextValue =
      props.value.slice(0, slashMatch.replaceFrom) +
      cmd.snippet +
      props.value.slice(slashMatch.replaceTo)
    const nextCursor = slashMatch.replaceFrom + cmd.snippet.length
    updateTextAndCursor(nextValue, nextCursor)
  }

  const applyEntityChoice = (node: NodeEnvelope) => {
    if (!entityMatch) return
    const trailing = props.value.slice(entityMatch.replaceTo)
    const suffix = trailing.startsWith(']]') ? '' : ']]'
    const inserted = `[[${node.key}${suffix}`
    const nextValue =
      props.value.slice(0, entityMatch.replaceFrom) +
      inserted +
      props.value.slice(entityMatch.replaceTo)
    const nextCursor = entityMatch.replaceFrom + inserted.length + (suffix === '' ? 2 : 0)
    updateTextAndCursor(nextValue, nextCursor)
  }

  const handleSelect = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget
    const pos = el.selectionStart ?? props.value.length
    setCursorPos(pos)
    if (props.onSelectionInfo && el.selectionEnd > el.selectionStart) {
      const quote = props.value.slice(el.selectionStart, el.selectionEnd).trim()
      if (quote) {
        props.onSelectionInfo({
          quote,
          lineStart: lineNumberAtOffset(props.value, el.selectionStart),
          lineEnd: lineNumberAtOffset(props.value, Math.max(el.selectionStart, el.selectionEnd - 1))
        })
      }
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (entityMatch && entitySuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setEntityIndex((i) => (i + 1) % entitySuggestions.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setEntityIndex((i) => (i - 1 + entitySuggestions.length) % entitySuggestions.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        applyEntityChoice(entitySuggestions[entityIndex] ?? entitySuggestions[0]!)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setEntityDismissedAt(entityMatch.replaceFrom)
        return
      }
    }

    if (slashMatch && filteredSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSlashIndex((i) => (i + 1) % filteredSlashCommands.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSlashIndex((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        applySlashCommand(filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0]!)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashDismissedAt(slashMatch.replaceFrom)
      }
    }
  }

  const toolbarActions: { label: string; onClick: () => void }[] = [
    { label: 'H1', onClick: () => prefixLine('# ') },
    { label: 'H2', onClick: () => prefixLine('## ') },
    { label: 'H3', onClick: () => prefixLine('### ') },
    { label: 'Bold', onClick: () => wrapSelection('**', '**', 'bold text') },
    { label: 'Italic', onClick: () => wrapSelection('*', '*', 'italic text') },
    { label: 'Code', onClick: () => wrapSelection('`', '`', 'code') },
    { label: 'Checklist', onClick: () => prefixLine('- [ ] ') },
    { label: 'Quote', onClick: () => prefixLine('> ') },
    { label: 'Callout', onClick: () => insertBlock('> [!NOTE]\n> Callout text') },
    {
      label: 'Table',
      onClick: () => insertBlock('| Column 1 | Column 2 |\n| --- | --- |\n| Value 1 | Value 2 |')
    }
  ]

  const showEditor = mode === 'edit' || mode === 'split'
  const showPreview = mode === 'preview' || mode === 'split'

  return (
    <div className="space-y-2 relative">
      {/* Formatting + Mode Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border px-2 py-1.5"
        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
      >
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label="Markdown formatting">
          {toolbarActions.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={!showEditor}
              onClick={action.onClick}
              className="px-2 py-0.5 rounded text-xs border cursor-pointer disabled:opacity-40"
              style={{
                borderColor: 'var(--border)',
                backgroundColor: 'var(--surface-1)',
                color: 'var(--text-primary)'
              }}
            >
              {action.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1" role="group" aria-label="Editor mode">
          {(['edit', 'split', 'preview'] as EditorMode[]).map((m) => {
            const label = m === 'edit' ? 'Edit' : m === 'split' ? 'Split' : 'Preview'
            const active = mode === m
            return (
              <button
                key={m}
                type="button"
                aria-pressed={active}
                onClick={() => setMode(m)}
                className="px-2 py-0.5 rounded text-xs border cursor-pointer"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border)',
                  backgroundColor: active ? 'var(--accent)' : 'var(--surface-1)',
                  color: active ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Editor / Split / Preview surface */}
      <div className={mode === 'split' ? 'grid grid-cols-1 md:grid-cols-2 gap-3' : ''}>
        {showEditor && (
          <div className="relative">
            <textarea
              ref={textareaRef}
              rows={props.rows ?? 14}
              value={props.value}
              onChange={(e) => {
                setCursorPos(e.target.selectionStart ?? e.target.value.length)
                setSlashDismissedAt(null)
                setEntityDismissedAt(null)
                props.onChange(e.target.value)
              }}
              onSelect={handleSelect}
              onKeyDown={handleKeyDown}
              aria-label="Page content"
              placeholder={props.placeholder ?? 'Write markdown documentation here… (type / for blocks, [[ for links)'}
              className="w-full rounded-[6px] border p-3 text-sm font-mono leading-relaxed"
              style={{
                backgroundColor: 'var(--surface-2)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)'
              }}
            />

            {slashMatch && filteredSlashCommands.length > 0 && (
              <div
                role="listbox"
                aria-label="Slash commands"
                className="absolute left-2 bottom-2 z-20 w-72 rounded-[8px] border p-1 shadow-lg space-y-0.5"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="px-2 py-0.5 text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
                  Insert block
                </div>
                {filteredSlashCommands.map((cmd, idx) => (
                  <button
                    key={cmd.id}
                    type="button"
                    role="option"
                    aria-selected={idx === slashIndex}
                    onClick={() => applySlashCommand(cmd)}
                    className="w-full text-left px-2 py-1 rounded text-xs flex items-center justify-between gap-2 cursor-pointer"
                    style={{
                      backgroundColor: idx === slashIndex ? 'var(--surface-2)' : 'transparent',
                      color: 'var(--text-primary)'
                    }}
                  >
                    <span className="font-medium">{cmd.label}</span>
                    <span className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>
                      {cmd.description}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {entityMatch && (
              <div
                role="listbox"
                aria-label="Workspace entity links"
                className="absolute left-2 bottom-2 z-30 w-80 rounded-[8px] border p-1 shadow-lg space-y-0.5"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="px-2 py-0.5 text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
                  Link workspace node
                </div>
                {entitySuggestions.length === 0 ? (
                  <div className="px-2 py-1 text-xs" style={{ color: 'var(--text-disabled)' }}>
                    No matching nodes
                  </div>
                ) : (
                  entitySuggestions.map((node, idx) => (
                    <button
                      key={node.id}
                      type="button"
                      role="option"
                      aria-selected={idx === entityIndex}
                      onClick={() => applyEntityChoice(node)}
                      className="w-full text-left px-2 py-1 rounded text-xs flex items-center justify-between gap-2 cursor-pointer"
                      style={{
                        backgroundColor: idx === entityIndex ? 'var(--surface-2)' : 'transparent',
                        color: 'var(--text-primary)'
                      }}
                    >
                      <span className="truncate font-medium">{node.title || node.key}</span>
                      <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                        {node.key}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {showPreview && <MarkdownPreview content={props.value} onOpenWikiLink={props.onOpenWikiLink} />}
      </div>
    </div>
  )
}
