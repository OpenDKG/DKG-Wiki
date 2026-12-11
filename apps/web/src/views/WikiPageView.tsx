// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState, type DragEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { AnnotationItem, BacklinkItem, NodeEnvelope, ProposalRow, TreeNode } from '../api/types'
import { BlockMarkdownEditor, type TextSelectionInfo } from '../components/BlockMarkdownEditor'
import { computeLineDiff } from '../lib/diff'

interface WikiPageViewProps {
  simpleMode?: boolean
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalKind: 'human' | 'agent' | 'system'
  selectedNodeKey?: string
  pages: NodeEnvelope[]
  allNodes?: NodeEnvelope[]
  onSelectNodeKey: (key: string) => void
  onOpenNode: (node: NodeEnvelope) => void
  onOpenDrawer: (node: NodeEnvelope, tab: 'chat' | 'history' | 'links' | 'provenance') => void
  onExploreGraph?: (nodeId: string) => void
  onNodeChanged: () => Promise<void>
  onNewPage: () => void
}

function TreeBranch({
  entries,
  selectedKey,
  onSelect
}: {
  entries: TreeNode[]
  selectedKey?: string
  onSelect: (key: string) => void
}) {
  return (
    <ul className="space-y-0.5">
      {entries.map((entry) => {
        const active = entry.node.key === selectedKey
        return (
          <li key={entry.node.id}>
            <button
              type="button"
              onClick={() => onSelect(entry.node.key)}
              className="w-full text-left px-2 py-1 rounded-[6px] text-xs truncate cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                color: active ? 'var(--accent)' : 'var(--text-primary)'
              }}
            >
              {entry.node.title || entry.node.key}
            </button>
            {entry.children.length > 0 && (
              <div className="pl-3 border-l ml-2" style={{ borderColor: 'var(--border)' }}>
                <TreeBranch entries={entry.children} selectedKey={selectedKey} onSelect={onSelect} />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

export function WikiPageView(props: WikiPageViewProps) {
  const [tree, setTree] = useState<TreeNode[]>([])
  const [treeQuery, setTreeQuery] = useState('')
  const [treeSort, setTreeSort] = useState<'tree' | 'title' | 'updated' | 'status'>('tree')
  const [liveCollabSync, setLiveCollabSync] = useState(true)
  const [liveSyncLabel, setLiveSyncLabel] = useState<'Synced' | 'Syncing…'>('Synced')
  const [pageKey, setPageKey] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [proposals, setProposals] = useState<ProposalRow[]>([])
  const [backlinks, setBacklinks] = useState<BacklinkItem[]>([])
  const [annotations, setAnnotations] = useState<AnnotationItem[]>([])
  const [annotationFilter, setAnnotationFilter] = useState<'all' | 'open' | 'resolved'>('all')
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null)
  const [annotationBody, setAnnotationBody] = useState('')
  const [anchorQuote, setAnchorQuote] = useState('')
  const [lineStart, setLineStart] = useState('')
  const [lineEnd, setLineEnd] = useState('')
  const [selectedText, setSelectedText] = useState<TextSelectionInfo | null>(null)
  const [proposeMode, setProposeMode] = useState(false)
  const [proposalSummary, setProposalSummary] = useState('')
  const [proposalDraft, setProposalDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dropActive, setDropActive] = useState(false)

  const currentPage = useMemo(() => {
    if (props.selectedNodeKey) {
      const exact = props.pages.find((page) => page.key === props.selectedNodeKey)
      if (exact) return exact
    }
    return props.pages[0] ?? null
  }, [props.pages, props.selectedNodeKey])

  useEffect(() => {
    let cancelled = false
    void props.api
      .getTree(props.workspaceId)
      .then((res) => {
        if (!cancelled) setTree(res.items)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [props.api, props.workspaceId, props.pages])

  const workspaceNodes = useMemo(() => props.allNodes ?? props.pages, [props.allNodes, props.pages])

  const filteredAnnotations = useMemo(() => {
    if (annotationFilter === 'open') {
      return annotations.filter((item) => item.meta.resolved !== true)
    }
    if (annotationFilter === 'resolved') {
      return annotations.filter((item) => item.meta.resolved === true)
    }
    return annotations
  }, [annotations, annotationFilter])

  useEffect(() => {
    if (!currentPage) return
    setPageKey(currentPage.key)
    setTitle(currentPage.title)
    setBody(currentPage.body)
    setProposalDraft(currentPage.body)
    setAnnotationBody('')
    setAnchorQuote('')
    setLineStart('')
    setLineEnd('')
    setSelectedText(null)
    setActiveAnnotationId(null)
    setNotice(null)
    setError(null)
    let cancelled = false
    void Promise.all([
      props.api.listProposals(currentPage.id, 'open'),
      props.api.getBacklinks(currentPage.id),
      props.api.listAnnotations(currentPage.id).catch(() => ({ items: [] as AnnotationItem[] }))
    ])
      .then(([propRes, backRes, annRes]) => {
        if (!cancelled) {
          setProposals(propRes.items)
          setBacklinks(backRes.items)
          setAnnotations(annRes.items)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [props.api, currentPage])

  const filteredPages = useMemo(() => {
    const q = treeQuery.trim().toLowerCase()
    if (!q) return null
    return props.pages.filter(
      (page) => page.title.toLowerCase().includes(q) || page.key.toLowerCase().includes(q)
    )
  }, [props.pages, treeQuery])

  // Google Docs-style debounced live auto-sync when Live Collaboration is enabled
  useEffect(() => {
    if (!liveCollabSync || !currentPage || busy) return
    if (title === currentPage.title && body === currentPage.body) return
    setLiveSyncLabel('Syncing…')
    const timer = window.setTimeout(() => {
      void props.api
        .updateNode(currentPage.id, currentPage.version, { title, body })
        .then(async () => {
          setLiveSyncLabel('Synced')
          await props.onNodeChanged()
        })
        .catch(() => {
          setLiveSyncLabel('Synced')
        })
    }, 1600)
    return () => window.clearTimeout(timer)
  }, [liveCollabSync, currentPage, title, body, busy, props])

  const savePage = async (status?: string) => {
    if (!currentPage) return
    const trimmedKey = pageKey.trim()
    if (!trimmedKey) {
      setError('Page key cannot be empty.')
      return
    }
    const keyChanged = trimmedKey !== currentPage.key
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await props.api.updateNode(currentPage.id, currentPage.version, {
        ...(keyChanged ? { key: trimmedKey } : {}),
        title,
        body,
        ...(status ? { status } : {})
      })
      if (updated.key !== currentPage.key) {
        props.onSelectNodeKey(updated.key)
      }
      await props.onNodeChanged()
      setNotice(
        status === 'published'
          ? 'Published revision saved.'
          : keyChanged
            ? 'Page moved and saved.'
            : 'Draft saved.'
      )
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const submitProposal = async () => {
    if (!currentPage) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const created = await props.api.createProposal(currentPage.id, proposalDraft, proposalSummary)
      setProposals([created])
      setProposeMode(false)
      setProposalSummary('')
      setNotice('Proposal submitted for human review.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const decideProposal = async (proposalId: string, decision: 'accept' | 'reject') => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (decision === 'accept') {
        await props.api.acceptProposal(proposalId)
        setNotice('Proposal accepted and applied to the page.')
      } else {
        await props.api.rejectProposal(proposalId)
        setNotice('Proposal rejected; page left unchanged.')
      }
      await props.onNodeChanged()
      if (currentPage) {
        const res = await props.api.listProposals(currentPage.id, 'open')
        setProposals(res.items)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDropActive(false)
    if (!currentPage) return
    const droppedId = event.dataTransfer.getData('text/opendkg-node-id')
    if (!droppedId || droppedId === currentPage.id) return
    setBusy(true)
    setError(null)
    try {
      await props.api.createLink(droppedId, currentPage.id, 'references')
      const res = await props.api.getBacklinks(currentPage.id)
      setBacklinks(res.items)
      setNotice('Linked dropped item via references relation.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const addAnnotation = async () => {
    if (!currentPage || annotationBody.trim().length === 0) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const parsedStart = lineStart.trim() ? Number(lineStart.trim()) : undefined
      const parsedEnd = lineEnd.trim() ? Number(lineEnd.trim()) : undefined
      const created = await props.api.createAnnotation(currentPage.id, {
        body: annotationBody.trim(),
        ...(anchorQuote.trim() ? { anchorQuote: anchorQuote.trim() } : {}),
        ...(parsedStart && Number.isInteger(parsedStart) && parsedStart > 0 ? { lineStart: parsedStart } : {}),
        ...(parsedEnd && Number.isInteger(parsedEnd) && parsedEnd > 0 ? { lineEnd: parsedEnd } : {})
      })
      setAnnotations((prev) => [...prev, created])
      setAnnotationBody('')
      setAnchorQuote('')
      setLineStart('')
      setLineEnd('')
      setNotice('Inline annotation added.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleAnnotationResolved = async (annotation: AnnotationItem) => {
    if (!currentPage) return
    setBusy(true)
    setError(null)
    try {
      const nextResolved = annotation.meta.resolved !== true
      const updated = await props.api.updateAnnotation(currentPage.id, annotation.id, {
        resolved: nextResolved
      })
      setAnnotations((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="w-full p-5 grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-5">
      {/* Tree column */}
      <div
        className="rounded-[10px] border p-3 space-y-3 h-fit"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between gap-1">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Pages
          </h2>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setLiveCollabSync((v) => !v)}
              title="Google Docs-style live auto-sync across multiple users & AI agents"
              className="text-[10px] px-1.5 py-0.5 rounded border cursor-pointer"
              style={{
                borderColor: liveCollabSync ? 'var(--success)' : 'var(--border)',
                color: liveCollabSync ? 'var(--success)' : 'var(--text-disabled)'
              }}
            >
              {liveCollabSync ? `● ${liveSyncLabel}` : '○ Manual'}
            </button>
            <button
              type="button"
              onClick={props.onNewPage}
              className="text-xs px-2 py-0.5 rounded-[6px] text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              + New
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <input
            type="text"
            value={treeQuery}
            onChange={(e) => setTreeQuery(e.target.value)}
            placeholder="Filter pages…"
            aria-label="Filter pages"
            className="w-full rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <select
            aria-label="Sort pages"
            value={treeSort}
            onChange={(e) => setTreeSort(e.target.value as 'tree' | 'title' | 'updated' | 'status')}
            className="w-full rounded-[6px] border px-2 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <option value="tree">Sort: Folder Tree</option>
            <option value="title">Sort: Title A–Z</option>
            <option value="updated">Sort: Recently Updated</option>
            <option value="status">Sort: Status</option>
          </select>
        </div>

        {props.pages.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No pages yet.
          </p>
        ) : filteredPages || treeSort !== 'tree' ? (
          <ul className="space-y-0.5">
            {[...(filteredPages ?? props.pages)]
              .sort((a, b) => {
                if (treeSort === 'title') return (a.title || a.key).localeCompare(b.title || b.key)
                if (treeSort === 'updated') return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
                if (treeSort === 'status') return a.status.localeCompare(b.status)
                return 0
              })
              .map((page) => (
                <li key={page.id}>
                  <button
                    type="button"
                    onClick={() => props.onSelectNodeKey(page.key)}
                    className="w-full text-left px-2 py-1 rounded-[6px] text-xs truncate cursor-pointer flex items-center justify-between gap-1"
                    style={{
                      backgroundColor: page.key === currentPage?.key ? 'var(--surface-2)' : 'transparent',
                      color: page.key === currentPage?.key ? 'var(--accent)' : 'var(--text-primary)'
                    }}
                  >
                    <span className="truncate">{page.title || page.key}</span>
                    {treeSort === 'status' && (
                      <span className="text-[10px] shrink-0" style={{ color: 'var(--text-disabled)' }}>
                        {page.status}
                      </span>
                    )}
                  </button>
                </li>
              ))}
          </ul>
        ) : (
          <TreeBranch entries={tree} selectedKey={currentPage?.key} onSelect={props.onSelectNodeKey} />
        )}
      </div>

      {/* Document center */}
      {!currentPage ? (
        <div
          className="rounded-[10px] border p-6 flex items-center justify-between gap-4 h-fit"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div>
            <h1 className="text-base font-semibold">No page selected</h1>
            <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>
              Create your first knowledge page to start writing and reviewing proposals.
            </p>
          </div>
          <button
            type="button"
            onClick={props.onNewPage}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            New page
          </button>
        </div>
      ) : (
        <div
          className="space-y-4 rounded-[10px] border p-5"
          style={{
            backgroundColor: 'var(--surface-1)',
            borderColor: dropActive ? 'var(--accent)' : 'var(--border)'
          }}
          onDragOver={(e) => {
            e.preventDefault()
            setDropActive(true)
          }}
          onDragLeave={() => setDropActive(false)}
          onDrop={(e) => void handleDrop(e)}
        >
          {dropActive && (
            <div
              className="rounded-[6px] border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
            >
              Drop to create a <strong>references</strong> link to this page.
            </div>
          )}

          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b" style={{ borderColor: 'var(--border)' }}>
            {!props.simpleMode ? (
              <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                <input
                  type="text"
                  value={pageKey}
                  onChange={(e) => setPageKey(e.target.value)}
                  aria-label="Page key"
                  disabled={
                    proposeMode ||
                    busy ||
                    (props.principalKind !== 'human' &&
                      ['published', 'approved', 'archived'].includes(currentPage.status))
                  }
                  className="font-mono rounded-[6px] border px-2 py-0.5 text-xs min-w-[160px]"
                  style={{
                    backgroundColor: 'var(--surface-2)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)'
                  }}
                />
                <span className="px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>
                  {currentPage.status} · v{currentPage.version}
                </span>
              </div>
            ) : (
              <div className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                📄 Editing page
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5">
              {!props.simpleMode && (
                <>
                  <button
                    type="button"
                    onClick={() => setProposeMode((prev) => !prev)}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    {proposeMode ? 'Cancel proposal' : 'Propose change'}
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(currentPage, 'chat')}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Chat
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(currentPage, 'history')}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    History
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(currentPage, 'links')}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Links
                  </button>
                  <button
                    type="button"
                    onClick={() => props.onOpenDrawer(currentPage, 'provenance')}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Provenance
                  </button>
                  {props.onExploreGraph && (
                    <button
                      type="button"
                      onClick={() => props.onExploreGraph!(currentPage.id)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                    >
                      Subgraph
                    </button>
                  )}
                </>
              )}
              {props.simpleMode && (
                <button
                  type="button"
                  aria-label="Provenance"
                  onClick={() => props.onOpenDrawer(currentPage, 'provenance')}
                  className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  Info
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void savePage()}
                className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Save
              </button>
              {props.principalKind === 'human' && currentPage.status !== 'published' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void savePage('published')}
                  className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                  style={{ backgroundColor: 'var(--success)' }}
                >
                  Publish
                </button>
              )}
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-[6px] border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
            >
              {error}
            </div>
          )}

          {notice && (
            <div
              className="rounded-[6px] border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
            >
              {notice}
            </div>
          )}

          {/* Inline Agent Proposals */}
          {proposals.map((proposal) => {
            const diffLines = computeLineDiff(currentPage.body, proposal.body)
            return (
              <div
                key={proposal.id}
                className="rounded-[10px] border p-3 space-y-2"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--warning)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs">
                    <strong style={{ color: 'var(--warning)' }}>Pending proposal</strong>
                    {proposal.summary ? ` — ${proposal.summary}` : ''}
                    <span className="ml-2" style={{ color: 'var(--text-disabled)' }}>
                      (base v{proposal.baseVersion})
                    </span>
                  </div>
                  {props.principalKind === 'human' ? (
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void decideProposal(proposal.id, 'accept')}
                        className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--success)' }}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void decideProposal(proposal.id, 'reject')}
                        className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                      >
                        Reject
                      </button>
                    </div>
                  ) : (
                    <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      Awaiting human decision
                    </span>
                  )}
                </div>

                <pre className="rounded-[6px] border p-2 text-xs overflow-x-auto font-mono" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg)' }}>
                  {diffLines.map((line, index) => (
                    <div
                      key={index}
                      style={{
                        color:
                          line.kind === 'add'
                            ? 'var(--success)'
                            : line.kind === 'remove'
                              ? 'var(--danger)'
                              : 'var(--text-secondary)'
                      }}
                    >
                      {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
                      {line.text}
                    </div>
                  ))}
                </pre>
              </div>
            )
          })}

          {proposeMode ? (
            <div className="space-y-3 rounded-[10px] border p-3" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
              <input
                type="text"
                value={proposalSummary}
                onChange={(e) => setProposalSummary(e.target.value)}
                placeholder="Summary of proposed change…"
                className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <textarea
                rows={10}
                value={proposalDraft}
                onChange={(e) => setProposalDraft(e.target.value)}
                aria-label="Proposed body"
                className="w-full rounded-[6px] border p-3 text-sm font-mono"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void submitProposal()}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Submit proposal
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                aria-label="Page title"
                className="w-full bg-transparent text-2xl font-semibold outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              <BlockMarkdownEditor
                value={body}
                onChange={setBody}
                nodes={workspaceNodes}
                onSearchNodes={(q) => props.api.search(props.workspaceId, q).then((res) => res.items)}
                onOpenWikiLink={(key) => {
                  const target = workspaceNodes.find((item) => item.key === key)
                  if (target) props.onOpenNode(target)
                  else props.onSelectNodeKey(key)
                }}
                onSelectionInfo={setSelectedText}
                annotations={annotations}
                activeAnnotationId={activeAnnotationId}
                onSelectAnnotation={(ann) => {
                  setActiveAnnotationId(ann.id)
                  if (ann.meta.resolved === true) setAnnotationFilter('all')
                }}
              />
            </div>
          )}

          {/* Inline Annotations & Backlinks (Advanced Mode only) */}
          {!props.simpleMode && (
          <>
          <div className="pt-3 border-t space-y-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Inline Annotations ({annotations.length})
              </h3>
              <div className="flex items-center gap-1" role="group" aria-label="Annotation filter">
                {(['all', 'open', 'resolved'] as const).map((filterKey) => {
                  const active = annotationFilter === filterKey
                  const label = filterKey === 'all' ? 'All' : filterKey === 'open' ? 'Open' : 'Resolved'
                  return (
                    <button
                      key={filterKey}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setAnnotationFilter(filterKey)}
                      className="px-2 py-0.5 rounded text-xs border cursor-pointer"
                      style={{
                        borderColor: active ? 'var(--accent)' : 'var(--border)',
                        backgroundColor: active ? 'var(--accent)' : 'var(--surface-2)',
                        color: active ? '#ffffff' : 'var(--text-secondary)'
                      }}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div
              className="rounded-[8px] border p-3 space-y-2"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_90px_90px] gap-2">
                <input
                  type="text"
                  value={anchorQuote}
                  onChange={(e) => setAnchorQuote(e.target.value)}
                  placeholder="Anchor quote (optional)…"
                  aria-label="Anchor quote"
                  className="rounded-[6px] border px-2 py-1 text-xs"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <input
                  type="number"
                  min={1}
                  value={lineStart}
                  onChange={(e) => setLineStart(e.target.value)}
                  placeholder="Line start"
                  aria-label="Line start"
                  className="rounded-[6px] border px-2 py-1 text-xs"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <input
                  type="number"
                  min={1}
                  value={lineEnd}
                  onChange={(e) => setLineEnd(e.target.value)}
                  placeholder="Line end"
                  aria-label="Line end"
                  className="rounded-[6px] border px-2 py-1 text-xs"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>

              {selectedText && (
                <div className="flex items-center justify-between gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <span className="truncate">
                    Selected L{selectedText.lineStart}
                    {selectedText.lineEnd > selectedText.lineStart ? `–L${selectedText.lineEnd}` : ''}: “{selectedText.quote}”
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setAnchorQuote(selectedText.quote)
                      setLineStart(String(selectedText.lineStart))
                      setLineEnd(String(selectedText.lineEnd))
                    }}
                    className="px-2 py-0.5 rounded border text-xs shrink-0 cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                  >
                    Use selection
                  </button>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={annotationBody}
                  onChange={(e) => setAnnotationBody(e.target.value)}
                  placeholder="Add an inline comment or review note…"
                  aria-label="Annotation comment"
                  className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <button
                  type="button"
                  disabled={busy || annotationBody.trim().length === 0}
                  onClick={() => void addAnnotation()}
                  className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  Add annotation
                </button>
              </div>
            </div>

            {filteredAnnotations.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                No annotations matching this filter.
              </p>
            ) : (
              <ul className="space-y-2">
                {filteredAnnotations.map((item) => {
                  const isResolved = item.meta.resolved === true
                  const quote = typeof item.meta.anchorQuote === 'string' ? item.meta.anchorQuote : null
                  const start = typeof item.meta.lineStart === 'number' ? item.meta.lineStart : null
                  const end = typeof item.meta.lineEnd === 'number' ? item.meta.lineEnd : null
                  const lineLabel =
                    start !== null ? (end !== null && end !== start ? `L${start}–L${end}` : `L${start}`) : null
                  return (
                    <li
                      key={item.id}
                      data-annotation-card-id={item.id}
                      data-active={activeAnnotationId === item.id ? 'true' : undefined}
                      onClick={() => setActiveAnnotationId(item.id)}
                      className="rounded-[8px] border p-2.5 space-y-1.5 cursor-pointer"
                      style={{
                        backgroundColor: 'var(--surface-2)',
                        borderColor:
                          activeAnnotationId === item.id
                            ? 'var(--warning)'
                            : isResolved
                              ? 'var(--border)'
                              : 'var(--accent)'
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span
                            className="px-1.5 py-0.5 rounded text-[11px] font-medium"
                            style={{
                              backgroundColor: 'var(--surface-1)',
                              color: isResolved ? 'var(--success)' : 'var(--warning)'
                            }}
                          >
                            {isResolved ? 'Resolved' : 'Open'}
                          </span>
                          {lineLabel && (
                            <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              {lineLabel}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void toggleAnnotationResolved(item)}
                          className="px-2 py-0.5 rounded-[6px] border text-xs cursor-pointer"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                        >
                          {isResolved ? 'Reopen' : 'Resolve'}
                        </button>
                      </div>
                      {quote && (
                        <blockquote
                          className="border-l-2 pl-2 text-xs italic"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          “{quote}”
                        </blockquote>
                      )}
                      <p className="text-xs" style={{ color: 'var(--text-primary)' }}>
                        {item.body}
                      </p>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* Backlinks */}
          <div className="pt-3 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
            <h3 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              Backlinks ({backlinks.length})
            </h3>
            {backlinks.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                No incoming references yet. Drag a note or task onto this page to link it.
              </p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {backlinks.map((item) => (
                  <li key={`${item.relation}-${item.node.id}`}>
                    <button
                      type="button"
                      onClick={() => props.onOpenNode(item.node)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                    >
                      <span style={{ color: 'var(--text-secondary)' }}>{item.relation}:</span>{' '}
                      {item.node.title || item.node.key}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          </>
          )}
        </div>
      )}
    </div>
  )
}
