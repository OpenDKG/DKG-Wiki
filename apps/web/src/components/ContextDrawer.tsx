// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { LinkRelation, MemberRow, NodeEnvelope, NodeLink, NodeRevision, ProvenanceInfo } from '../api/types'
import { connectNodeStream } from '../api/ws'
import { CloseIcon } from './Icons'
import { PrincipalBadge } from './PrincipalBadge'

export type DrawerTab = 'chat' | 'history' | 'links' | 'provenance'

interface ContextDrawerProps {
  open: boolean
  tab: DrawerTab
  node: NodeEnvelope | null
  api: ApiClient
  allNodes: NodeEnvelope[]
  principalKind?: 'human' | 'agent' | 'system'
  members?: MemberRow[]
  onSelectTab: (tab: DrawerTab) => void
  onClose: () => void
  onNodeUpdated: (node: NodeEnvelope) => void
  onOpenNode: (node: NodeEnvelope) => void
}

const RELATIONS: LinkRelation[] = [
  'references',
  'cites',
  'implements',
  'blocks',
  'attached_to',
  'produced',
  'mentions',
  'parent'
]

const mergeChatMessages = (prev: NodeEnvelope[], incoming: NodeEnvelope[]): NodeEnvelope[] => {
  const byId = new Map<string, NodeEnvelope>()
  for (const item of prev) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  return Array.from(byId.values())
}

export function ContextDrawer(props: ContextDrawerProps) {
  const [chatItems, setChatItems] = useState<NodeEnvelope[]>([])
  const [chatText, setChatText] = useState('')
  const [revisions, setRevisions] = useState<NodeRevision[]>([])
  const [links, setLinks] = useState<{ outgoing: NodeLink[]; incoming: NodeLink[] }>({
    outgoing: [],
    incoming: []
  })
  const [provenance, setProvenance] = useState<ProvenanceInfo | null>(null)
  const [provenanceSubtab, setProvenanceSubtab] = useState<'revision' | 'delivery' | 'fidelity' | 'graph'>(
    'revision'
  )
  const [linkTargetId, setLinkTargetId] = useState('')
  const [linkRelation, setLinkRelation] = useState<LinkRelation>('references')
  const [provenanceNotice, setProvenanceNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const node = props.node

  useEffect(() => {
    if (!props.open || !node) return
    let cancelled = false
    setError(null)
    setProvenanceNotice(null)
    const load = async () => {
      try {
        if (props.tab === 'chat') {
          const res = await props.api.listChat(node.id)
          if (!cancelled) setChatItems(res.items)
        } else if (props.tab === 'history') {
          const res = await props.api.getRevisions(node.id)
          if (!cancelled) setRevisions(res.items)
        } else if (props.tab === 'links') {
          const res = await props.api.getLinks(node.id)
          if (!cancelled) setLinks(res)
        } else if (props.tab === 'provenance') {
          const res = await props.api.getProvenance(node.id)
          if (!cancelled) setProvenance(res)
        }
      } catch (err) {
        if (!cancelled) setError(formatErrorSentence(err))
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [props.open, props.tab, node, props.api])

  useEffect(() => {
    if (!props.open || !node || props.tab !== 'chat') return
    const token = typeof props.api.getToken === 'function' ? props.api.getToken() : ''
    if (!token) return
    let cancelled = false
    return connectNodeStream({
      workspaceId: node.workspaceId,
      nodeId: node.id,
      token,
      onEvent: () => {
        void props.api
          .listChat(node.id)
          .then((res) => {
            if (!cancelled) setChatItems((prev) => mergeChatMessages(prev, res.items))
          })
          .catch(() => {
            // ignore background chat refresh error
          })
      }
    })
  }, [props.open, props.tab, node?.id, node?.workspaceId, props.api])

  if (!props.open || !node) return null

  const sendMessage = async (event: FormEvent) => {
    event.preventDefault()
    if (!chatText.trim()) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.sendChat(node.id, chatText.trim())
      setChatItems((prev) => mergeChatMessages(prev, [created]))
      setChatText('')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const addLink = async (event: FormEvent) => {
    event.preventDefault()
    if (!linkTargetId) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.createLink(node.id, linkTargetId, linkRelation)
      setLinks((prev) => ({ ...prev, outgoing: [...prev.outgoing, created] }))
      setLinkTargetId('')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const rollback = async (version: number) => {
    setBusy(true)
    setError(null)
    try {
      const restored = await props.api.rollbackNode(node.id, version)
      props.onNodeUpdated(restored)
      const rev = await props.api.getRevisions(node.id)
      setRevisions(rev.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const publishToArchive = async () => {
    setBusy(true)
    setError(null)
    setProvenanceNotice(null)
    try {
      const res = await props.api.publishNodeToArchive(node.id)
      props.onNodeUpdated(res.node)
      const refreshed = await props.api.getProvenance(node.id)
      setProvenance(refreshed)
      setProvenanceNotice(`Published to DKG Archive (${res.manifest.dkgRef ?? 'confirmed'}).`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const rehydrateSwm = async () => {
    setBusy(true)
    setError(null)
    setProvenanceNotice(null)
    try {
      let revisionId = provenance?.latestRevision?.id
      if (!revisionId) {
        const rev = await props.api.getRevisions(node.id)
        revisionId = rev.items[0]?.id
      }
      if (!revisionId) {
        setError('No revision ID available to re-hydrate.')
        return
      }
      const res = await props.api.rehydrateMemory(revisionId)
      const refreshed = await props.api.getProvenance(node.id)
      setProvenance(refreshed)
      setProvenanceNotice(
        `SWM re-hydration: ${res.fidelity}${res.hashMatches ? ' (hash verified)' : ' (hash mismatch)'}.`
      )
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside
      aria-label="Context inspector"
      className="border-l flex flex-col shrink-0 w-[380px] max-w-full overflow-hidden xl:static fixed right-0 top-12 bottom-0 z-30"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="px-3 py-2.5 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
        <div className="min-w-0">
          <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
            {node.type}
          </div>
          <div className="text-sm font-medium truncate">{node.title || node.key}</div>
        </div>
        <button
          type="button"
          onClick={props.onClose}
          aria-label="Close context drawer"
          className="p-1 rounded-[6px] border cursor-pointer"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
        >
          <CloseIcon size={14} />
        </button>
      </div>

      <div className="flex border-b px-2 pt-1.5 gap-1" role="tablist" style={{ borderColor: 'var(--border)' }}>
        {(
          [
            ['chat', 'Chat'],
            ['history', 'History'],
            ['links', 'Links'],
            ['provenance', 'Provenance']
          ] as [DrawerTab, string][]
        ).map(([id, label]) => {
          const active = props.tab === id
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => props.onSelectTab(id)}
              className="px-2.5 py-1.5 text-xs font-medium rounded-t-[6px] cursor-pointer"
              style={{
                backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent'
              }}
            >
              {label}
            </button>
          )
        })}
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {error && (
          <div
            role="alert"
            className="rounded-[6px] border px-2.5 py-2 text-xs"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
          >
            {error}
          </div>
        )}

        {props.tab === 'chat' && (
          <div className="flex flex-col h-full justify-between gap-3">
            <div className="space-y-2">
              {chatItems.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  No thread messages on this item yet. Start a discussion bound to this item.
                </p>
              ) : (
                chatItems.map((msg) => (
                  <div
                    key={msg.id}
                    className="rounded-[6px] border p-2.5 text-xs space-y-1"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    <div className="flex items-center justify-between" style={{ color: 'var(--text-disabled)' }}>
                      <PrincipalBadge principalId={msg.createdBy} members={props.members} showBadge={false} />
                      <span>{new Date(msg.createdAt).toLocaleTimeString()}</span>
                    </div>
                    <p className="whitespace-pre-wrap" style={{ color: 'var(--text-primary)' }}>
                      {msg.body}
                    </p>
                  </div>
                ))
              )}
            </div>

            <form onSubmit={(e) => void sendMessage(e)} className="flex gap-2">
              <input
                type="text"
                value={chatText}
                onChange={(e) => setChatText(e.target.value)}
                placeholder="Write a message on this thread…"
                className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Send
              </button>
            </form>
          </div>
        )}

        {props.tab === 'history' && (
          <div className="space-y-2">
            {revisions.map((rev) => (
              <div
                key={rev.id}
                className="rounded-[6px] border p-2.5 text-xs space-y-1.5"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold">Version {rev.version}</span>
                  <span style={{ color: 'var(--text-disabled)' }}>
                    {new Date(rev.createdAt).toLocaleString()}
                  </span>
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>
                  Author: <PrincipalBadge principalId={rev.authorPrincipalId} members={props.members} />
                </div>
                {rev.version !== node.version && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void rollback(rev.version)}
                    className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                  >
                    Restore v{rev.version}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {props.tab === 'links' && (
          <div className="space-y-4">
            <form onSubmit={(e) => void addLink(e)} className="space-y-2">
              <label className="block text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                Create link from this item
              </label>
              <select
                value={linkRelation}
                onChange={(e) => setLinkRelation(e.target.value as LinkRelation)}
                className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                {RELATIONS.map((rel) => (
                  <option key={rel} value={rel}>
                    {rel}
                  </option>
                ))}
              </select>
              <select
                value={linkTargetId}
                onChange={(e) => setLinkTargetId(e.target.value)}
                className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">Select target item…</option>
                {props.allNodes
                  .filter((candidate) => candidate.id !== node.id)
                  .map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      [{candidate.type}] {candidate.title || candidate.key}
                    </option>
                  ))}
              </select>
              <button
                type="submit"
                disabled={busy || !linkTargetId}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Add link
              </button>
            </form>

            <div>
              <h4 className="text-xs font-semibold mb-1.5">Outgoing ({links.outgoing.length})</h4>
              <ul className="space-y-1 text-xs">
                {links.outgoing.map((link) => {
                  const target = props.allNodes.find((item) => item.id === link.toNodeId)
                  return (
                    <li
                      key={link.id}
                      className="rounded-[6px] border px-2.5 py-1.5 flex items-center justify-between"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                    >
                      <span className="truncate">
                        <strong>{link.relation}</strong> → {target?.title || target?.key || link.toNodeId}
                      </span>
                      {target && (
                        <button
                          type="button"
                          onClick={() => props.onOpenNode(target)}
                          className="text-xs cursor-pointer"
                          style={{ color: 'var(--accent)' }}
                        >
                          Open
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>

            <div>
              <h4 className="text-xs font-semibold mb-1.5">Incoming ({links.incoming.length})</h4>
              <ul className="space-y-1 text-xs">
                {links.incoming.map((link) => {
                  const source = props.allNodes.find((item) => item.id === link.fromNodeId)
                  return (
                    <li
                      key={link.id}
                      className="rounded-[6px] border px-2.5 py-1.5 flex items-center justify-between"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                    >
                      <span className="truncate">
                        {source?.title || source?.key || link.fromNodeId} → <strong>{link.relation}</strong>
                      </span>
                      {source && (
                        <button
                          type="button"
                          onClick={() => props.onOpenNode(source)}
                          className="text-xs cursor-pointer"
                          style={{ color: 'var(--accent)' }}
                        >
                          Open
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          </div>
        )}

        {props.tab === 'provenance' && (
          <div className="space-y-3 text-xs">
            <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              DKG Provenance &amp; Node Sync Inspector
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busy || props.principalKind === 'agent' || props.principalKind === 'system'}
                onClick={() => void publishToArchive()}
                className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Publish to DKG Archive
              </button>
              <button
                type="button"
                disabled={busy || !provenance}
                onClick={() => void rehydrateSwm()}
                className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                Re-hydrate SWM
              </button>
            </div>

            {(props.principalKind === 'agent' || props.principalKind === 'system') && (
              <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Human principal required to publish to DKG Archive.
              </p>
            )}

            {provenanceNotice && (
              <div
                role="status"
                className="rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
              >
                {provenanceNotice}
              </div>
            )}

            <div className="grid grid-cols-4 gap-1">
              {(
                [
                  ['revision', 'Revision'],
                  ['delivery', 'Delivery'],
                  ['fidelity', 'Fidelity'],
                  ['graph', 'Graph']
                ] as const
              ).map(([subId, label]) => (
                <button
                  key={subId}
                  type="button"
                  onClick={() => setProvenanceSubtab(subId)}
                  className="px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer"
                  style={{
                    backgroundColor: provenanceSubtab === subId ? 'var(--surface-2)' : 'transparent',
                    borderColor: provenanceSubtab === subId ? 'var(--accent)' : 'var(--border)',
                    color: provenanceSubtab === subId ? 'var(--text-primary)' : 'var(--text-secondary)'
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {!provenance ? (
              <p style={{ color: 'var(--text-secondary)' }}>Loading provenance snapshot…</p>
            ) : (
              <div
                className="rounded-[10px] border p-3 space-y-2"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                {provenanceSubtab === 'revision' && (
                  <>
                    <div>
                      <span style={{ color: 'var(--text-secondary)' }}>Current version:</span> v{provenance.version} (
                      {provenance.revisionCount} total)
                    </div>
                    <div>
                      <span style={{ color: 'var(--text-secondary)' }}>Author:</span>{' '}
                      <PrincipalBadge
                        principalId={provenance.latestRevision?.authorPrincipalId}
                        members={props.members}
                        emptyLabel="—"
                      />
                    </div>
                    <div className="break-all">
                      <span style={{ color: 'var(--text-secondary)' }}>Canonical JCS Hash:</span>{' '}
                      <code className="font-mono text-[11px]">{provenance.latestRevision?.hash ?? '—'}</code>
                    </div>
                  </>
                )}

                {provenanceSubtab === 'delivery' && (
                  <>
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2 h-2 rounded-full inline-block"
                        style={{
                          backgroundColor:
                            provenance.deliveryState === 'CONFIRMED' || provenance.deliveryState === 'DELIVERED_ACKED'
                              ? 'var(--success)'
                              : 'var(--warning)'
                        }}
                      />
                      <strong>{provenance.deliveryState}</strong>
                      {provenance.tier && (
                        <span className="px-1.5 py-0.5 rounded border text-[10px]" style={{ borderColor: 'var(--border)' }}>
                          {provenance.tier}
                        </span>
                      )}
                    </div>
                    {provenance.acks && provenance.acks.length > 0 && (
                      <div style={{ color: 'var(--text-secondary)' }}>
                        Verified peer ACKs: <strong>{provenance.acks.length}</strong>
                      </div>
                    )}
                    {provenance.lastError && (
                      <div style={{ color: 'var(--danger)' }}>Last error: {provenance.lastError}</div>
                    )}
                    <p style={{ color: 'var(--text-secondary)' }}>
                      {provenance.deliveryState === 'LOCAL_ONLY'
                        ? 'Stored in the local relational archive. Peer replication and Ed25519 ACKs await a live DKG V10 edge node (#40).'
                        : 'Confirmed against DKG Knowledge Asset archive.'}
                    </p>
                  </>
                )}

                {provenanceSubtab === 'fidelity' && (
                  <>
                    <div>
                      <span style={{ color: 'var(--text-secondary)' }}>Fidelity:</span>{' '}
                      <strong>{provenance.fidelity}</strong>
                      {provenance.archiveState && (
                        <span className="ml-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          (Archive: {provenance.archiveState})
                        </span>
                      )}
                    </div>
                    <p style={{ color: 'var(--text-secondary)' }}>
                      Honest verification status from the archive without inferred SWM TTL guarantees.
                    </p>
                  </>
                )}

                {provenanceSubtab === 'graph' && (
                  <>
                    <div>
                      <span style={{ color: 'var(--text-secondary)' }}>UAL / DKG Ref:</span>{' '}
                      <code className="font-mono">{provenance.dkgRef ?? 'Not published to DKG yet'}</code>
                    </div>
                    <div style={{ color: 'var(--text-secondary)' }}>
                      SWM TTL state: {provenance.dkgRef ? 'Backed by Knowledge Asset' : 'Local relational storage only'}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
