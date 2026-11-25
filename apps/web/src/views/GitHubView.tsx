import { useEffect, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { GithubObjectRow, GithubRepositoryRow, NodeEnvelope } from '../api/types'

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
  const [linkTargetByObj, setLinkTargetByObj] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = async () => {
    try {
      const [repoRes, objRes, capRes] = await Promise.all([
        props.api.listGithubRepos(props.workspaceId),
        props.api.listGithubObjects(props.workspaceId),
        props.api.getGithubCapabilities()
      ])
      setRepos(repoRes.items)
      setObjects(objRes.items)
      setCapabilities(capRes.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  useEffect(() => {
    void load()
  }, [props.workspaceId])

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

  return (
    <section className="max-w-[1100px] mx-auto p-6 space-y-6">
      <div>
        <h1 className="text-xl font-semibold">GitHub Integration</h1>
        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          Connected repositories, projected issues and pull requests, and your effective capabilities.
        </p>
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
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          Linked repositories ({repos.length})
        </h2>
        {repos.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No repositories linked yet. Link a repository under Settings.
          </p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {repos.map((repo) => (
              <li key={repo.id} className="flex items-center justify-between">
                <span className="font-mono">{repo.fullName}</span>
                <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  branch: {repo.defaultBranch}
                </span>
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
            {objects.map((obj) => (
              <div
                key={obj.id}
                className="rounded-[6px] border p-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="space-y-0.5">
                  <div className="font-medium">
                    [{obj.kind}] #{obj.number} · {obj.title}
                  </div>
                  <div style={{ color: 'var(--text-secondary)' }}>
                    state: {obj.state} · checks: {obj.checks} · review: {obj.reviewState}
                  </div>
                </div>
                <div className="flex items-center gap-2">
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
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
