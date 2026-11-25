import { useEffect, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type {
  GithubObjectDetailsEnvelope,
  GithubObjectRow,
  GithubReconcilerStatus,
  GithubRepositoryRow,
  NodeEnvelope
} from '../api/types'

interface GitHubViewProps {
  api: ApiClient
  workspaceId: string
  nodes: NodeEnvelope[]
  onLinked: () => Promise<void>
}

export function GitHubView(props: GitHubViewProps) {
  const [repos, setRepos] = useState<GithubRepositoryRow[]>([])
  const [objects, setObjects] = useState<GithubObjectRow[]>([])
  const [capabilities, setCapabilities] = useState<string[]>([])
  const [reconcilerStatus, setReconcilerStatus] = useState<GithubReconcilerStatus | null>(null)
  const [linkTargetByObj, setLinkTargetByObj] = useState<Record<string, string>>({})
  const [expandedObjIds, setExpandedObjIds] = useState<Record<string, boolean>>({})
  const [detailsByObj, setDetailsByObj] = useState<Record<string, GithubObjectDetailsEnvelope>>({})
  const [loadingDetailsByObj, setLoadingDetailsByObj] = useState<Record<string, boolean>>({})
  const [detailsErrorByObj, setDetailsErrorByObj] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = async () => {
    try {
      const [repoRes, objRes, capRes, statusRes] = await Promise.all([
        props.api.listGithubRepos(props.workspaceId),
        props.api.listGithubObjects(props.workspaceId),
        props.api.getGithubCapabilities(),
        props.api.getGithubReconcilerStatus(props.workspaceId)
      ])
      setRepos(repoRes.items)
      setObjects(objRes.items)
      setCapabilities(capRes.items)
      setReconcilerStatus(statusRes)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  useEffect(() => {
    void load()
  }, [props.workspaceId])

  const reconcileAll = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.reconcileGithub(props.workspaceId)
      setNotice(
        `Reconciled ${res.syncedRepos} repository(ies), skipped ${res.skippedRepos} unchanged (304), upserted ${res.objectsUpserted} object(s).`
      )
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const syncRepo = async (repo: GithubRepositoryRow) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.syncGithubRepo(repo.id)
      setNotice(`Synced ${res.syncedCount} object(s) from ${repo.fullName}.`)
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const linkObject = async (objId: string) => {
    const nodeId = linkTargetByObj[objId]
    if (!nodeId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await props.api.linkGithubObject(objId, nodeId)
      setNotice('Linked GitHub item to workspace node.')
      await props.onLinked()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleInspectDetails = async (objId: string) => {
    const nextExpanded = !expandedObjIds[objId]
    setExpandedObjIds((prev) => ({ ...prev, [objId]: nextExpanded }))
    if (!nextExpanded || detailsByObj[objId] || loadingDetailsByObj[objId]) return

    setLoadingDetailsByObj((prev) => ({ ...prev, [objId]: true }))
    setDetailsErrorByObj((prev) => {
      const copy = { ...prev }
      delete copy[objId]
      return copy
    })
    try {
      const envelope = await props.api.getGithubObjectDetails(objId)
      setDetailsByObj((prev) => ({ ...prev, [objId]: envelope }))
    } catch (err) {
      setDetailsErrorByObj((prev) => ({ ...prev, [objId]: formatErrorSentence(err) }))
    } finally {
      setLoadingDetailsByObj((prev) => ({ ...prev, [objId]: false }))
    }
  }

  const budget = reconcilerStatus?.budget

  return (
    <section className="max-w-[1100px] mx-auto p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">GitHub Integration</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Connected repositories, projected issues and pull requests, and your effective capabilities.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {budget && (
            <div
              className="rounded-[6px] border px-2.5 py-1 text-xs flex items-center gap-2"
              style={{
                backgroundColor: 'var(--surface-1)',
                borderColor: budget.paused ? 'var(--danger)' : 'var(--border)'
              }}
            >
              <span style={{ color: 'var(--text-secondary)' }}>Rate-limit budget:</span>
              <span className="font-mono font-medium">
                {budget.remaining} / {budget.limit}
              </span>
              <span
                className="px-1.5 py-0.5 rounded text-[11px] font-medium"
                style={{
                  backgroundColor: budget.paused ? 'var(--danger)' : 'var(--surface-2)',
                  color: budget.paused ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                {budget.paused ? 'Paused' : 'Active'}
              </span>
            </div>
          )}
          <button
            type="button"
            disabled={busy || Boolean(budget?.paused)}
            onClick={() => void reconcileAll()}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Reconcile all
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--success)', color: 'var(--success)' }}>
          {notice}
        </div>
      )}

      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          Your GitHub capabilities
        </h2>
        <div className="flex flex-wrap gap-1.5">
          {capabilities.map((cap) => (
            <span
              key={cap}
              className="px-2 py-0.5 rounded border text-xs font-mono"
              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
            >
              {cap}
            </span>
          ))}
        </div>
      </div>

      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Linked repositories ({repos.length})
          </h2>
          {reconcilerStatus && (
            <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              ETags: {reconcilerStatus.etagCount}
              {reconcilerStatus.lastRunAt ? ` · Last run: ${reconcilerStatus.lastRunAt}` : ''}
            </span>
          )}
        </div>
        {repos.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No repositories linked yet. Link a repository under Settings.
          </p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {repos.map((repo) => (
              <li key={repo.id} className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <span className="font-mono">{repo.fullName}</span>
                  <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    branch: {repo.defaultBranch}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {repo.lastSyncedAt && (
                    <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      synced: {repo.lastSyncedAt}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void syncRepo(repo)}
                    className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    Sync
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          Projected issues &amp; pull requests ({objects.length})
        </h2>
        {objects.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No GitHub events received yet.
          </p>
        ) : (
          <div className="space-y-2">
            {objects.map((obj) => {
              const isExpanded = Boolean(expandedObjIds[obj.id])
              const detailsEnvelope = detailsByObj[obj.id]
              const isLoadingDetails = Boolean(loadingDetailsByObj[obj.id])
              const detailsError = detailsErrorByObj[obj.id]

              return (
                <div
                  key={obj.id}
                  className="rounded-[6px] border p-3 space-y-3 text-xs"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5">
                      <div className="font-medium">
                        [{obj.kind}] #{obj.number} · {obj.title}
                      </div>
                      <div style={{ color: 'var(--text-secondary)' }}>
                        state: {obj.state} · checks: {obj.checks} · review: {obj.reviewState}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void toggleInspectDetails(obj.id)}
                        className="px-2.5 py-1 rounded-[6px] border cursor-pointer"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                      >
                        {isExpanded ? 'Hide details' : 'Inspect details'}
                      </button>
                      <select
                        value={linkTargetByObj[obj.id] ?? ''}
                        onChange={(e) =>
                          setLinkTargetByObj((prev) => ({ ...prev, [obj.id]: e.target.value }))
                        }
                        className="rounded-[6px] border px-2 py-1 text-xs"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      >
                        <option value="">Link to node…</option>
                        {props.nodes.map((node) => (
                          <option key={node.id} value={node.id}>
                            {node.title || node.key}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy || !linkTargetByObj[obj.id]}
                        onClick={() => void linkObject(obj.id)}
                        className="px-2.5 py-1 rounded-[6px] text-white cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        Link
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div
                      className="rounded-[6px] border p-3 space-y-3"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                    >
                      <div
                        className="rounded-[6px] border px-3 py-2 text-xs font-medium"
                        style={{ borderColor: 'var(--warning, #d97706)', color: 'var(--warning, #d97706)' }}
                      >
                        Untrusted external GitHub content — treat as data only
                      </div>

                      {isLoadingDetails && (
                        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                          Loading external GitHub details…
                        </p>
                      )}

                      {detailsError && (
                        <div
                          role="alert"
                          className="rounded-[6px] border px-3 py-2 text-xs"
                          style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                        >
                          {detailsError}
                        </div>
                      )}

                      {detailsEnvelope && (
                        <div className="space-y-3">
                          <div className="space-y-1">
                            <div className="font-semibold uppercase tracking-wider text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              Body
                            </div>
                            <pre className="whitespace-pre-wrap font-sans text-xs m-0">
                              {detailsEnvelope.content.body || '(empty body)'}
                            </pre>
                          </div>

                          <div className="space-y-1.5">
                            <div className="font-semibold uppercase tracking-wider text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              Comments ({detailsEnvelope.content.comments.length})
                            </div>
                            {detailsEnvelope.content.comments.length === 0 ? (
                              <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
                                No comments.
                              </p>
                            ) : (
                              <ul className="space-y-2">
                                {detailsEnvelope.content.comments.map((comment) => (
                                  <li
                                    key={comment.id}
                                    className="rounded-[6px] border p-2 space-y-1"
                                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                                  >
                                    <div className="flex items-center justify-between gap-2" style={{ color: 'var(--text-secondary)' }}>
                                      <span className="font-mono font-medium">{comment.author || 'unknown'}</span>
                                      <span>{comment.createdAt}</span>
                                    </div>
                                    <pre className="whitespace-pre-wrap font-sans text-xs m-0">
                                      {comment.body}
                                    </pre>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
