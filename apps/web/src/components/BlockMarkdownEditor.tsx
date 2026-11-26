// SPDX-License-Identifier: GPL-3.0-or-later
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SyntheticEvent
} from 'react'
import { EditorContent, Extension, useEditor, type Editor } from '@tiptap/react'
import Highlight from '@tiptap/extension-highlight'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'
import type { AnnotationItem, NodeEnvelope } from '../api/types'
import {
  collectAnchoredAnnotations,
  isSafeHref,
  markdownToTipTapHtml,
  tipTapHtmlToMarkdown
} from '../lib/markdown-tiptap'

export type EditorMode = 'blocks' | 'edit' | 'split' | 'preview'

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
  annotations?: AnnotationItem[]
  activeAnnotationId?: string | null
  onSelectAnnotation?: (annotation: AnnotationItem) => void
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

const ANNOTATION_PLUGIN_KEY = new PluginKey('dkgAnnotationHighlights')

function highlightAnnotatedPlainText(
  text: string,
  keyPrefix: string,
  anchored: ReturnType<typeof collectAnchoredAnnotations>,
  activeAnnotationId?: string | null,
  onSelectAnnotation?: (annotation: AnnotationItem) => void
): ReactNode {
  if (anchored.length === 0 || text.length === 0) return text
  const lower = text.toLowerCase()
  const intervals: Array<{ start: number; end: number; annotation: AnnotationItem }> = []

  for (const { annotation, quote } of anchored) {
    const needle = quote.toLowerCase()
    let idx = 0
    while (idx < lower.length) {
      const hit = lower.indexOf(needle, idx)
      if (hit === -1) break
      const overlaps = intervals.some((iv) => !(hit + quote.length <= iv.start || hit >= iv.end))
      if (!overlaps) {
        intervals.push({ start: hit, end: hit + quote.length, annotation })
      }
      idx = hit + Math.max(1, quote.length)
    }
  }

  if (intervals.length === 0) return text
  intervals.sort((a, b) => a.start - b.start)

  const parts: ReactNode[] = []
  let cursor = 0
  intervals.forEach((iv, i) => {
    if (iv.start > cursor) {
      parts.push(text.slice(cursor, iv.start))
    }
    const resolved = iv.annotation.meta.resolved === true
    const isActive = activeAnnotationId === iv.annotation.id
    parts.push(
      <mark
        key={`${keyPrefix}-ann-${i}`}
        data-annotation-id={iv.annotation.id}
        data-annotation-status={resolved ? 'resolved' : 'open'}
        onClick={() => onSelectAnnotation?.(iv.annotation)}
        className="rounded px-0.5 cursor-pointer"
        style={{
          backgroundColor: resolved ? 'rgba(16, 185, 129, 0.16)' : 'rgba(245, 158, 11, 0.25)',
          borderBottom: `2px solid ${resolved ? 'var(--success)' : 'var(--warning)'}`,
          outline: isActive ? '2px solid var(--accent)' : undefined,
          color: 'inherit'
        }}
      >
        {text.slice(iv.start, iv.end)}
      </mark>
    )
    cursor = iv.end
  })
  if (cursor < text.length) {
    parts.push(text.slice(cursor))
  }
  return <Fragment key={keyPrefix}>{parts}</Fragment>
}

function renderInlineMarkdown(
  text: string,
  keyPrefix: string,
  onOpenWikiLink?: (key: string) => void,
  anchored: ReturnType<typeof collectAnchoredAnnotations> = [],
  activeAnnotationId?: string | null,
  onSelectAnnotation?: (annotation: AnnotationItem) => void
): ReactNode[] {
  const tokens: ReactNode[] = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\)|\[\[[^\]\n]+\]\])/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let idx = 0

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(
        highlightAnnotatedPlainText(
          text.slice(lastIndex, match.index),
          `${keyPrefix}-plain-${idx}`,
          anchored,
          activeAnnotationId,
          onSelectAnnotation
        )
      )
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
    tokens.push(
      highlightAnnotatedPlainText(
        text.slice(lastIndex),
        `${keyPrefix}-tail`,
        anchored,
        activeAnnotationId,
        onSelectAnnotation
      )
    )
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
  onOpenWikiLink,
  annotations,
  activeAnnotationId,
  onSelectAnnotation
}: {
  content: string
  onOpenWikiLink?: (key: string) => void
  annotations?: AnnotationItem[]
  activeAnnotationId?: string | null
  onSelectAnnotation?: (annotation: AnnotationItem) => void
}) {
  const anchored = useMemo(() => collectAnchoredAnnotations(annotations), [annotations])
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
      const inner = renderInlineMarkdown(text, k, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)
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
                    {renderInlineMarkdown(h, `${k}-h-${colIdx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {headers.map((_, colIdx) => (
                    <td key={colIdx} className="border px-2 py-1" style={{ borderColor: 'var(--border)' }}>
                      {renderInlineMarkdown(
                        row[colIdx] ?? '',
                        `${k}-r-${rowIdx}-${colIdx}`,
                        onOpenWikiLink,
                        anchored,
                        activeAnnotationId,
                        onSelectAnnotation
                      )}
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
              <p key={idx}>
                {renderInlineMarkdown(ql, `${k}-${idx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
              </p>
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
              <p key={idx}>
                {renderInlineMarkdown(ql, `${k}-${idx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
              </p>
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
                {renderInlineMarkdown(item.text, `${k}-${idx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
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
            <li key={idx}>
              {renderInlineMarkdown(item, `${k}-${idx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
            </li>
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
            <li key={idx}>
              {renderInlineMarkdown(item, `${k}-${idx}`, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
            </li>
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
        {renderInlineMarkdown(paraLines.join(' '), k, onOpenWikiLink, anchored, activeAnnotationId, onSelectAnnotation)}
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

function findLineNumberForQuote(markdown: string, quote: string): { lineStart: number; lineEnd: number } {
  const idx = markdown.indexOf(quote)
  if (idx === -1) return { lineStart: 1, lineEnd: 1 }
  return {
    lineStart: lineNumberAtOffset(markdown, idx),
    lineEnd: lineNumberAtOffset(markdown, Math.max(idx, idx + quote.length - 1))
  }
}

interface TriggerMatch {
  query: string
  replaceFrom: number
  replaceTo: number
}

function moveTopLevelBlock(editor: Editor, direction: -1 | 1): boolean {
  const { state, view } = editor
  const { $from } = state.selection
  if ($from.depth < 1) return false
  const doc = state.doc
  const idx = $from.index(0)
  const targetIdx = idx + direction
  if (targetIdx < 0 || targetIdx >= doc.childCount) return false

  let posBeforeCurrent = 0
  for (let i = 0; i < idx; i += 1) posBeforeCurrent += doc.child(i).nodeSize
  const currentNode = doc.child(idx)
  const tr = state.tr

  if (direction === -1) {
    const prevNode = doc.child(idx - 1)
    const prevStart = posBeforeCurrent - prevNode.nodeSize
    tr.replaceWith(prevStart, posBeforeCurrent + currentNode.nodeSize, [currentNode, prevNode])
    const targetCursor = Math.min(prevStart + 1, tr.doc.content.size)
    tr.setSelection(TextSelection.near(tr.doc.resolve(targetCursor)))
  } else {
    const nextNode = doc.child(idx + 1)
    const nextEnd = posBeforeCurrent + currentNode.nodeSize + nextNode.nodeSize
    tr.replaceWith(posBeforeCurrent, nextEnd, [nextNode, currentNode])
    const targetCursor = Math.min(posBeforeCurrent + nextNode.nodeSize + 1, tr.doc.content.size)
    tr.setSelection(TextSelection.near(tr.doc.resolve(targetCursor)))
  }

  view.dispatch(tr)
  view.focus()
  return true
}

export function BlockMarkdownEditor(props: BlockMarkdownEditorProps) {
  const [mode, setMode] = useState<EditorMode>(props.defaultMode ?? 'blocks')
  const [cursorPos, setCursorPos] = useState<number>(props.value.length)
  const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null)
  const [entityDismissedAt, setEntityDismissedAt] = useState<number | null>(null)
  const [blockSlashMatch, setBlockSlashMatch] = useState<TriggerMatch | null>(null)
  const [blockEntityMatch, setBlockEntityMatch] = useState<TriggerMatch | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [entityIndex, setEntityIndex] = useState(0)
  const [remoteNodes, setRemoteNodes] = useState<NodeEnvelope[]>([])
  const [canMoveUp, setCanMoveUp] = useState(false)
  const [canMoveDown, setCanMoveDown] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const lastSyncedMarkdownRef = useRef<string>(props.value)
  const propsRef = useRef(props)
  propsRef.current = props
  const annotationsRef = useRef(props.annotations)
  annotationsRef.current = props.annotations
  const activeAnnotationIdRef = useRef(props.activeAnnotationId)
  activeAnnotationIdRef.current = props.activeAnnotationId

  const slashDismissedRef = useRef(slashDismissedAt)
  slashDismissedRef.current = slashDismissedAt
  const entityDismissedRef = useRef(entityDismissedAt)
  entityDismissedRef.current = entityDismissedAt

  const detectBlockTriggers = (ed: Editor) => {
    const { state } = ed
    const { $from, from, to } = state.selection
    const idx = $from.depth >= 1 ? $from.index(0) : 0
    setCanMoveUp(idx > 0)
    setCanMoveDown(idx < state.doc.childCount - 1)

    const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc')
    const blockStart = $from.start()

    const eMatch = /\[\[([^\]\n]*)$/.exec(textBefore)
    if (eMatch) {
      const startPos = blockStart + textBefore.length - eMatch[0].length
      if (entityDismissedRef.current !== startPos) {
        setBlockEntityMatch({ query: eMatch[1]!, replaceFrom: startPos, replaceTo: $from.pos })
      } else {
        setBlockEntityMatch(null)
      }
    } else {
      setBlockEntityMatch(null)
    }

    const sMatch = /^\s*\/([^\s]*)$/.exec(textBefore)
    if (sMatch) {
      const slashPos = blockStart + textBefore.indexOf('/')
      if (slashDismissedRef.current !== slashPos) {
        setBlockSlashMatch({ query: sMatch[1]!.toLowerCase(), replaceFrom: slashPos, replaceTo: $from.pos })
      } else {
        setBlockSlashMatch(null)
      }
    } else {
      setBlockSlashMatch(null)
    }

    if (propsRef.current.onSelectionInfo && to > from) {
      const quote = state.doc.textBetween(from, to, '\n', '\ufffc').trim()
      if (quote) {
        const lineRange = findLineNumberForQuote(lastSyncedMarkdownRef.current, quote)
        propsRef.current.onSelectionInfo({ quote, ...lineRange })
      }
    }
  }

  const annotationExtension = useMemo(
    () =>
      Extension.create({
        name: 'dkgAnnotationHighlights',
        addProseMirrorPlugins() {
          return [
            new Plugin({
              key: ANNOTATION_PLUGIN_KEY,
              props: {
                decorations: (state) => {
                  const anchored = collectAnchoredAnnotations(annotationsRef.current)
                  if (anchored.length === 0) return DecorationSet.empty
                  const decorations: Decoration[] = []
                  state.doc.descendants((node, pos) => {
                    if (!node.isText || !node.text) return
                    const lowerText = node.text.toLowerCase()
                    for (const { annotation, quote } of anchored) {
                      const needle = quote.toLowerCase()
                      let startIdx = 0
                      while (startIdx < lowerText.length) {
                        const matchIdx = lowerText.indexOf(needle, startIdx)
                        if (matchIdx === -1) break
                        const resolved = annotation.meta.resolved === true
                        const isActive = activeAnnotationIdRef.current === annotation.id
                        decorations.push(
                          Decoration.inline(pos + matchIdx, pos + matchIdx + quote.length, {
                            nodeName: 'mark',
                            'data-annotation-id': annotation.id,
                            'data-annotation-status': resolved ? 'resolved' : 'open',
                            class: 'rounded px-0.5 cursor-pointer',
                            style: resolved
                              ? `background-color: rgba(16, 185, 129, 0.16); border-bottom: 2px solid var(--success);${
                                  isActive ? ' outline: 2px solid var(--accent);' : ''
                                }`
                              : `background-color: rgba(245, 158, 11, 0.25); border-bottom: 2px solid var(--warning);${
                                  isActive ? ' outline: 2px solid var(--accent);' : ''
                                }`
                          })
                        )
                        startIdx = matchIdx + Math.max(1, quote.length)
                      }
                    }
                  })
                  return DecorationSet.create(state.doc, decorations)
                },
                handleClick: (_view, _pos, event) => {
                  const target = event.target as HTMLElement | null
                  const mark = target?.closest?.('[data-annotation-id]')
                  if (mark) {
                    const id = mark.getAttribute('data-annotation-id')
                    const found = annotationsRef.current?.find((a) => a.id === id)
                    if (found) {
                      propsRef.current.onSelectAnnotation?.(found)
                      return true
                    }
                  }
                  const link = target?.closest?.('a')
                  if (link) {
                    const text = (link.textContent ?? '').trim()
                    if (text.startsWith('[[') && text.endsWith(']]')) {
                      propsRef.current.onOpenWikiLink?.(text.slice(2, -2).trim())
                      return true
                    }
                  }
                  return false
                }
              }
            })
          ]
        }
      }),
    []
  )

  const editorKeyHandlerRef = useRef<(event: KeyboardEvent) => boolean>(() => false)

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        link: {
          openOnClick: false,
          isAllowedUri: (url) => isSafeHref(url)
        }
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Highlight.configure({ multicolor: true }),
      annotationExtension
    ],
    content: markdownToTipTapHtml(props.value),
    editorProps: {
      attributes: {
        'aria-label': 'Block page content',
        'data-testid': 'tiptap-editor-content',
        class:
          'prose prose-sm max-w-none outline-none min-h-[260px] p-3 text-sm leading-relaxed space-y-2'
      },
      handleKeyDown: (_view, event) => editorKeyHandlerRef.current(event)
    },
    onCreate: ({ editor: ed }) => {
      if (ed.state.doc.childCount > 0) {
        ed.commands.setTextSelection(1)
      }
      detectBlockTriggers(ed)
    },
    onUpdate: ({ editor: ed }) => {
      const md = tipTapHtmlToMarkdown(ed.getHTML())
      if (md !== lastSyncedMarkdownRef.current) {
        lastSyncedMarkdownRef.current = md
        propsRef.current.onChange(md)
      }
      detectBlockTriggers(ed)
    },
    onSelectionUpdate: ({ editor: ed }) => {
      detectBlockTriggers(ed)
    }
  })

  // Sync external Markdown changes (page switch, raw edit mode toggle, proposal apply) into TipTap
  useEffect(() => {
    if (!editor || mode !== 'blocks') return
    if (props.value !== lastSyncedMarkdownRef.current) {
      lastSyncedMarkdownRef.current = props.value
      editor.commands.setContent(markdownToTipTapHtml(props.value), { emitUpdate: false })
      if (!editor.isFocused && editor.state.doc.childCount > 0) {
        editor.commands.setTextSelection(1)
      }
      detectBlockTriggers(editor)
    }
  }, [props.value, mode, editor])

  // Refresh inline annotation highlight decorations whenever annotations or selection changes
  useEffect(() => {
    if (!editor) return
    editor.view.dispatch(editor.state.tr.setMeta('annotationHighlightsUpdate', true))
  }, [props.annotations, props.activeAnnotationId, editor])

  const textareaSlashMatch = useMemo(() => {
    if (mode === 'blocks' || mode === 'preview') return null
    const before = props.value.slice(0, cursorPos)
    const lineStart = before.lastIndexOf('\n') + 1
    const lineText = before.slice(lineStart)
    const match = /^\s*\/([^\s]*)$/.exec(lineText)
    if (!match) return null
    const slashOffset = lineStart + lineText.indexOf('/')
    if (slashDismissedAt === slashOffset) return null
    return { query: match[1]!.toLowerCase(), replaceFrom: slashOffset, replaceTo: cursorPos }
  }, [mode, props.value, cursorPos, slashDismissedAt])

  const textareaEntityMatch = useMemo(() => {
    if (mode === 'blocks' || mode === 'preview') return null
    const before = props.value.slice(0, cursorPos)
    const match = /\[\[([^\]\n]*)$/.exec(before)
    if (!match) return null
    const startOffset = before.length - match[0].length
    if (entityDismissedAt === startOffset) return null
    return { query: match[1]!, replaceFrom: startOffset, replaceTo: cursorPos }
  }, [mode, props.value, cursorPos, entityDismissedAt])

  const activeSlashMatch = mode === 'blocks' ? blockSlashMatch : textareaSlashMatch
  const activeEntityMatch = mode === 'blocks' ? blockEntityMatch : textareaEntityMatch

  const filteredSlashCommands = useMemo(() => {
    if (!activeSlashMatch) return []
    if (!activeSlashMatch.query) return SLASH_COMMANDS
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(activeSlashMatch.query) ||
        cmd.id.toLowerCase().includes(activeSlashMatch.query)
    )
  }, [activeSlashMatch])

  useEffect(() => {
    if (!activeEntityMatch || !props.onSearchNodes) {
      setRemoteNodes([])
      return
    }
    const q = activeEntityMatch.query.trim()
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
  }, [activeEntityMatch, props.onSearchNodes])

  const entitySuggestions = useMemo(() => {
    if (!activeEntityMatch) return []
    const q = activeEntityMatch.query.trim().toLowerCase()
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
  }, [activeEntityMatch, props.nodes, remoteNodes])

  useEffect(() => {
    setSlashIndex(0)
  }, [activeSlashMatch?.query])

  useEffect(() => {
    setEntityIndex(0)
  }, [activeEntityMatch?.query])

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
    if (mode === 'blocks') {
      if (!editor || !blockSlashMatch) return
      const range = { from: blockSlashMatch.replaceFrom, to: blockSlashMatch.replaceTo }
      setBlockSlashMatch(null)
      setSlashDismissedAt(null)
      if (cmd.id === 'heading') {
        editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run()
      } else if (cmd.id === 'checklist') {
        editor.chain().focus().deleteRange(range).toggleTaskList().run()
      } else if (cmd.id === 'code') {
        editor.chain().focus().deleteRange(range).setCodeBlock().run()
      } else if (cmd.id === 'callout') {
        editor.chain().focus().deleteRange(range).insertContent('<blockquote><p>[!NOTE]</p><p>Callout text</p></blockquote>').run()
      } else if (cmd.id === 'table') {
        editor.chain().focus().deleteRange(range).insertTable({ rows: 2, cols: 2, withHeaderRow: true }).run()
      } else if (cmd.id === 'link') {
        editor.chain().focus().insertContentAt(range, '[[').run()
      }
      detectBlockTriggers(editor)
      return
    }

    if (!textareaSlashMatch) return
    const nextValue =
      props.value.slice(0, textareaSlashMatch.replaceFrom) +
      cmd.snippet +
      props.value.slice(textareaSlashMatch.replaceTo)
    const nextCursor = textareaSlashMatch.replaceFrom + cmd.snippet.length
    updateTextAndCursor(nextValue, nextCursor)
  }

  const applyEntityChoice = (node: NodeEnvelope) => {
    if (mode === 'blocks') {
      if (!editor || !blockEntityMatch) return
      const range = { from: blockEntityMatch.replaceFrom, to: blockEntityMatch.replaceTo }
      const inserted = `[[${node.key}]] `
      setBlockEntityMatch(null)
      setEntityDismissedAt(null)
      editor.chain().focus().insertContentAt(range, inserted).run()
      detectBlockTriggers(editor)
      return
    }

    if (!textareaEntityMatch) return
    const trailing = props.value.slice(textareaEntityMatch.replaceTo)
    const suffix = trailing.startsWith(']]') ? '' : ']]'
    const inserted = `[[${node.key}${suffix}`
    const nextValue =
      props.value.slice(0, textareaEntityMatch.replaceFrom) +
      inserted +
      props.value.slice(textareaEntityMatch.replaceTo)
    const nextCursor = textareaEntityMatch.replaceFrom + inserted.length + (suffix === '' ? 2 : 0)
    updateTextAndCursor(nextValue, nextCursor)
  }

  editorKeyHandlerRef.current = (event: KeyboardEvent) => {
    if (blockEntityMatch && entitySuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setEntityIndex((i) => (i + 1) % entitySuggestions.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setEntityIndex((i) => (i - 1 + entitySuggestions.length) % entitySuggestions.length)
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        applyEntityChoice(entitySuggestions[entityIndex] ?? entitySuggestions[0]!)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setEntityDismissedAt(blockEntityMatch.replaceFrom)
        return true
      }
    }

    if (blockSlashMatch && filteredSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSlashIndex((i) => (i + 1) % filteredSlashCommands.length)
        return true
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSlashIndex((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length)
        return true
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        applySlashCommand(filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0]!)
        return true
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSlashDismissedAt(blockSlashMatch.replaceFrom)
        return true
      }
    }

    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && editor) {
      event.preventDefault()
      return moveTopLevelBlock(editor, event.key === 'ArrowUp' ? -1 : 1)
    }

    return false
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

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (textareaEntityMatch && entitySuggestions.length > 0) {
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
        setEntityDismissedAt(textareaEntityMatch.replaceFrom)
        return
      }
    }

    if (textareaSlashMatch && filteredSlashCommands.length > 0) {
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
        setSlashDismissedAt(textareaSlashMatch.replaceFrom)
      }
    }
  }

  const toolbarActions: { label: string; onClick: () => void; active?: boolean }[] = [
    {
      label: 'H1',
      active: mode === 'blocks' && editor?.isActive('heading', { level: 1 }),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleHeading({ level: 1 }).run()
          : prefixLine('# ')
    },
    {
      label: 'H2',
      active: mode === 'blocks' && editor?.isActive('heading', { level: 2 }),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleHeading({ level: 2 }).run()
          : prefixLine('## ')
    },
    {
      label: 'H3',
      active: mode === 'blocks' && editor?.isActive('heading', { level: 3 }),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleHeading({ level: 3 }).run()
          : prefixLine('### ')
    },
    {
      label: 'Bold',
      active: mode === 'blocks' && editor?.isActive('bold'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleBold().run()
          : wrapSelection('**', '**', 'bold text')
    },
    {
      label: 'Italic',
      active: mode === 'blocks' && editor?.isActive('italic'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleItalic().run()
          : wrapSelection('*', '*', 'italic text')
    },
    {
      label: 'Code',
      active: mode === 'blocks' && editor?.isActive('code'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleCode().run()
          : wrapSelection('`', '`', 'code')
    },
    {
      label: 'Checklist',
      active: mode === 'blocks' && editor?.isActive('taskList'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleTaskList().run()
          : prefixLine('- [ ] ')
    },
    {
      label: 'Quote',
      active: mode === 'blocks' && editor?.isActive('blockquote'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().toggleBlockquote().run()
          : prefixLine('> ')
    },
    {
      label: 'Callout',
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().insertContent('<blockquote><p>[!NOTE]</p><p>Callout text</p></blockquote>').run()
          : insertBlock('> [!NOTE]\n> Callout text')
    },
    {
      label: 'Table',
      active: mode === 'blocks' && editor?.isActive('table'),
      onClick: () =>
        mode === 'blocks'
          ? editor?.chain().focus().insertTable({ rows: 2, cols: 2, withHeaderRow: true }).run()
          : insertBlock('| Column 1 | Column 2 |\n| --- | --- |\n| Value 1 | Value 2 |')
    }
  ]

  const showBlocks = mode === 'blocks'
  const showTextarea = mode === 'edit' || mode === 'split'
  const showPreview = mode === 'preview' || mode === 'split'
  const canFormat = mode !== 'preview'

  return (
    <div className="space-y-2 relative" data-testid="block-markdown-editor">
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
              disabled={!canFormat}
              aria-pressed={action.active}
              onClick={action.onClick}
              className="px-2 py-0.5 rounded text-xs border cursor-pointer disabled:opacity-40"
              style={{
                borderColor: action.active ? 'var(--accent)' : 'var(--border)',
                backgroundColor: action.active ? 'var(--accent)' : 'var(--surface-1)',
                color: action.active ? '#ffffff' : 'var(--text-primary)'
              }}
            >
              {action.label}
            </button>
          ))}

          {showBlocks && (
            <>
              <span className="h-3.5 w-px mx-0.5" style={{ backgroundColor: 'var(--border)' }} />
              <button
                type="button"
                disabled={!editor || !canMoveUp}
                onClick={() => editor && moveTopLevelBlock(editor, -1)}
                aria-label="Move block up"
                className="px-2 py-0.5 rounded text-xs border cursor-pointer disabled:opacity-40"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--surface-1)',
                  color: 'var(--text-secondary)'
                }}
              >
                Block ↑
              </button>
              <button
                type="button"
                disabled={!editor || !canMoveDown}
                onClick={() => editor && moveTopLevelBlock(editor, 1)}
                aria-label="Move block down"
                className="px-2 py-0.5 rounded text-xs border cursor-pointer disabled:opacity-40"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: 'var(--surface-1)',
                  color: 'var(--text-secondary)'
                }}
              >
                Block ↓
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1" role="group" aria-label="Editor mode">
          {(
            [
              ['blocks', 'Blocks'],
              ['edit', 'Edit'],
              ['split', 'Split'],
              ['preview', 'Preview']
            ] as [EditorMode, string][]
          ).map(([m, label]) => {
            const active = mode === m
            return (
              <button
                key={m}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setSlashDismissedAt(null)
                  setEntityDismissedAt(null)
                  setMode(m)
                }}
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

      {/* Block / Edit / Split / Preview Surface */}
      <div className={mode === 'split' ? 'grid grid-cols-1 md:grid-cols-2 gap-3' : ''}>
        {(showBlocks || showTextarea) && (
          <div className="relative">
            {showBlocks ? (
              <div
                aria-label="Rich block editor"
                className="w-full rounded-[6px] border min-h-[260px]"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)'
                }}
              >
                <EditorContent editor={editor} />
                <style>{`
                  [data-testid="tiptap-editor-content"] h1 { font-size: 1.35rem; font-weight: 700; margin-top: 0.4rem; }
                  [data-testid="tiptap-editor-content"] h2 { font-size: 1.15rem; font-weight: 600; margin-top: 0.35rem; }
                  [data-testid="tiptap-editor-content"] h3 { font-size: 1rem; font-weight: 600; margin-top: 0.25rem; }
                  [data-testid="tiptap-editor-content"] ul { list-style: disc; padding-left: 1.25rem; }
                  [data-testid="tiptap-editor-content"] ol { list-style: decimal; padding-left: 1.25rem; }
                  [data-testid="tiptap-editor-content"] ul[data-type="taskList"] { list-style: none; padding-left: 0.25rem; }
                  [data-testid="tiptap-editor-content"] ul[data-type="taskList"] li { display: flex; align-items: flex-start; gap: 0.5rem; }
                  [data-testid="tiptap-editor-content"] blockquote { border-left: 3px solid var(--accent); padding-left: 0.75rem; color: var(--text-secondary); }
                  [data-testid="tiptap-editor-content"] pre { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 0.65rem; font-family: monospace; font-size: 0.8rem; }
                  [data-testid="tiptap-editor-content"] table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
                  [data-testid="tiptap-editor-content"] th, [data-testid="tiptap-editor-content"] td { border: 1px solid var(--border); padding: 0.35rem 0.5rem; text-align: left; }
                  [data-testid="tiptap-editor-content"] th { background: var(--surface-1); font-weight: 600; }
                `}</style>
              </div>
            ) : (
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
            )}

            {activeSlashMatch && filteredSlashCommands.length > 0 && (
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

            {activeEntityMatch && (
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

        {showPreview && (
          <MarkdownPreview
            content={props.value}
            onOpenWikiLink={props.onOpenWikiLink}
            annotations={props.annotations}
            activeAnnotationId={props.activeAnnotationId}
            onSelectAnnotation={props.onSelectAnnotation}
          />
        )}
      </div>
    </div>
  )
}
