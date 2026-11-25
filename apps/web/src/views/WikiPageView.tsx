import { useEffect, useMemo, useState, type DragEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { BacklinkItem, NodeEnvelope, ProposalRow, TreeNode } from '../api/types'
import { computeLineDiff } from '../lib/diff'

interface WikiPageViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  principalKind: 'human' | 'agent' | 'system'
  selectedNodeKey?: string
  pages: NodeEnvelope[]
  onSelectNodeKey: (key: string) => void
  onOpenNode: (node: NodeEnvelope) => void
  onOpenDrawer: (node: NodeEnvelope, tab: 'chat' | 'history' | 'links' | 'provenance') => void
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
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [proposals, setProposals] = useState<ProposalRow[]>([])
  const [backlinks, setBacklinks] = useState<BacklinkItem[]>([])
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

  useEffect(() => {
    if (!currentPage) return
    setTitle(currentPage.title)
    setBody(currentPage.body)
    setProposalDraft(currentPage.body)
    setNotice(null)
    setError(null)
    let cancelled = false
    void Promise.all([
      props.api.listProposals(currentPage.id, 'open'),
      props.api.getBacklinks(currentPage.id)
    ])
      .then(([propRes, backRes]) => {
        if (!cancelled) {
          setProposals(propRes.items)
          setBacklinks(backRes.items)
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

  const savePage = async (status?: string) => {
    if (!currentPage) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await props.api.updateNode(currentPage.id, currentPage.version, {
        title,
        body,
        ...(status ? { status } : {})
      })
      await props.onNodeChanged()
      setNotice(status === 'published' ? 'Published revision saved.' : 'Draft saved.')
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

  return (
    <div className="max-w-[1100px] mx-auto p-6 grid grid-cols-1 lg:grid-cols-[240px_1fr] gap-6">
      {/* Tree column */}
      <div
        className="rounded-[10px] border p-3 space-y-3 h-fit"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Pages
          </h2>
          <button
            type="button"
            onClick={props.onNewPage}
            className="text-xs px-2 py-0.5 rounded-[6px] text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            + New
          </button>
        </div>

        <input
          type="text"
          value={treeQuery}
          onChange={(e) => setTreeQuery(e.target.value)}
          placeholder="Filter pages…"
          aria-label="Filter pages"
          className="w-full rounded-[6px] border px-2 py-1 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />

        {props.pages.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No pages yet.
          </p>
        ) : filteredPages ? (
          <ul className="space-y-0.5">
            {filteredPages.map((page) => (
              <li key={page.id}>
                <button
                  type="button"
                  onClick={() => props.onSelectNodeKey(page.key)}
                  className="w-full text-left px-2 py-1 rounded-[6px] text-xs truncate cursor-pointer"
                  style={{
                    backgroundColor: page.key === currentPage?.key ? 'var(--surface-2)' : 'transparent',
                    color: page.key === currentPage?.key ? 'var(--accent)' : 'var(--text-primary)'
                  }}
                >
                  {page.title || page.key}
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
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <span className="font-mono">{currentPage.key}</span>
              <span className="px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>
                {currentPage.status} · v{currentPage.version}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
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
              <textarea
                rows={14}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                aria-label="Page content"
                placeholder="Write markdown documentation here…"
                className="w-full rounded-[6px] border p-3 text-sm font-mono leading-relaxed"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
          )}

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
        </div>
      )}
    </div>
  )
}
