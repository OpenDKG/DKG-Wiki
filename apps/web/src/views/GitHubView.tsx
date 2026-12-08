// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useMemo, useState } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import { GithubRepoBrowserCard } from '../components/GithubRepoBrowserCard'
import type {
  AgentRow,
  GithubObjectDetailsEnvelope,
  GithubObjectRow,
  GithubReconcilerStatus,
  GithubRepositoryRow,
  GithubWebhookStatus,
  NodeEnvelope
} from '../api/types'

interface GitHubViewProps {
  api: ApiClient
  workspaceId: string
  projectId?: string
  nodes: NodeEnvelope[]
  onLinked: () => Promise<void>
}

export function GitHubView(props: GitHubViewProps) {
  const [repos, setRepos] = useState<GithubRepositoryRow[]>([])
  const [objects, setObjects] = useState<GithubObjectRow[]>([])
  const [agents, setAgents] = useState<AgentRow[]>([])
  const [capabilities, setCapabilities] = useState<string[]>([])
  const [reconcilerStatus, setReconcilerStatus] = useState<GithubReconcilerStatus | null>(null)
  const [linkTargetByObj, setLinkTargetByObj] = useState<Record<string, string>>({})
  const [agentTargetByObj, setAgentTargetByObj] = useState<Record<string, string>>({})
  const [expandedObjIds, setExpandedObjIds] = useState<Record<string, boolean>>({})
  const [decisionOpenByObj, setDecisionOpenByObj] = useState<Record<string, boolean>>({})
  const [decisionTitleByObj, setDecisionTitleByObj] = useState<Record<string, string>>({})
  const [decisionBodyByObj, setDecisionBodyByObj] = useState<Record<string, string>>({})
  const [decisionArchiveByObj, setDecisionArchiveByObj] = useState<Record<string, boolean>>({})
  const [commentByObj, setCommentByObj] = useState<Record<string, string>>({})
  const [detailsByObj, setDetailsByObj] = useState<Record<string, GithubObjectDetailsEnvelope>>({})
  const [loadingDetailsByObj, setLoadingDetailsByObj] = useState<Record<string, boolean>>({})
  const [detailsErrorByObj, setDetailsErrorByObj] = useState<Record<string, string>>({})
  const [webhookStatus, setWebhookStatus] = useState<GithubWebhookStatus | null>(null)
  const [simEvent, setSimEvent] = useState<'issues' | 'pull_request' | 'pull_request_review' | 'check_run' | 'ping'>('issues')
  const [simRepo, setSimRepo] = useState('')
  const [simNumber, setSimNumber] = useState('28')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const effectiveProjectId = props.projectId || props.nodes[0]?.projectId || ''
  const repoById = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos])

  const load = async () => {
    try {
      const [repoRes, objRes, capRes, statusRes, agentsRes, whRes] = await Promise.all([
        props.api.listGithubRepos(props.workspaceId),
        props.api.listGithubObjects(props.workspaceId),
        props.api.getGithubCapabilities(),
        props.api.getGithubReconcilerStatus(props.workspaceId),
        props.api.listAgents(props.workspaceId).catch(() => ({ items: [] as AgentRow[] })),
        props.api.getGithubWebhookStatus(props.workspaceId).catch(() => null)
      ])
      const loadedRepos = repoRes.items
      setRepos(loadedRepos)
      setSimRepo((prev) => prev || loadedRepos[0]?.fullName || '')
      setObjects(objRes.items)
      setCapabilities(capRes.items)
      setReconcilerStatus(statusRes)
      setAgents(agentsRes.items.filter((a) => a.status === 'active'))
      if (whRes && typeof whRes.endpointPath === 'string') {
        setWebhookStatus({
          ...whRes,
          recentDeliveries: Array.isArray(whRes.recentDeliveries) ? whRes.recentDeliveries : [],
          recentEvents: Array.isArray(whRes.recentEvents) ? whRes.recentEvents : []
        })
      }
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

  const assignAgent = async (obj: GithubObjectRow) => {
    const agentPrincipalId = agentTargetByObj[obj.id]
    if (!agentPrincipalId || !effectiveProjectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.assignAgentToGithubObject(obj.id, {
        agentPrincipalId,
        projectId: effectiveProjectId
      })
      setNotice(`Assigned agent task "${res.task.title}".`)
      await props.onLinked()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const captureDecision = async (obj: GithubObjectRow) => {
    const title = decisionTitleByObj[obj.id]?.trim()
    if (!title || !effectiveProjectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.captureGithubDecision(obj.id, {
        projectId: effectiveProjectId,
        title,
        body: decisionBodyByObj[obj.id]?.trim() || '',
        publishToArchive: Boolean(decisionArchiveByObj[obj.id])
      })
      setDecisionOpenByObj((prev) => ({ ...prev, [obj.id]: false }))
      setDecisionTitleByObj((prev) => ({ ...prev, [obj.id]: '' }))
      setDecisionBodyByObj((prev) => ({ ...prev, [obj.id]: '' }))
      setNotice(
        res.decision.dkgRef
          ? `Captured & archived decision "${res.decision.title}" (${res.decision.dkgRef}).`
          : `Captured decision "${res.decision.title}" (${res.decision.status}).`
      )
      await props.onLinked()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const postCommentAction = async (obj: GithubObjectRow) => {
    const repo = repoById.get(obj.repoId)
    const bodyText = commentByObj[obj.id]?.trim()
    if (!repo || !bodyText) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await props.api.executeGithubAction({
        workspaceId: props.workspaceId,
        action: 'comment',
        repoFullName: repo.fullName,
        targetNumber: obj.number,
        payload: { body: bodyText }
      })
      setCommentByObj((prev) => ({ ...prev, [obj.id]: '' }))
      setNotice(`Posted comment on ${repo.fullName}#${obj.number}.`)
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

  const simulateWebhook = async () => {
    const repoName = simRepo || repos[0]?.fullName
    if (!repoName) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const num = Number.parseInt(simNumber, 10)
      const res = await props.api.simulateGithubWebhook({
        workspaceId: props.workspaceId,
        repoFullName: repoName,
        event: simEvent,
        number: Number.isInteger(num) && num > 0 ? num : 101,
        reviewState: simEvent === 'pull_request_review' ? 'approved' : undefined,
        conclusion: simEvent === 'check_run' ? 'success' : undefined
      })
      setNotice(
        `Verified signed ${res.event} webhook (${res.signatureMode}, delivery ${res.deliveryId.slice(0, 12)}).`
      )
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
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

      {/* Repository Document Browser -> Open in Wiki / Push Commit */}
      <GithubRepoBrowserCard
        api={props.api}
        workspaceId={props.workspaceId}
        projectId={effectiveProjectId}
        defaultRepo={repos[0]?.fullName}
        onImported={props.onLinked}
      />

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

      {/* Webhook Pipeline & Live Signature Check */}
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              Webhook Pipeline
            </h2>
            <p className="text-[11px] mt-0.5 font-mono" style={{ color: 'var(--text-disabled)' }}>
              POST {webhookStatus?.endpointPath ?? '/api/v1/webhooks/github'}
            </p>
          </div>
          <span
            className="px-2 py-0.5 rounded-[6px] border text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--surface-2)',
              borderColor: webhookStatus?.configured ? 'var(--success)' : 'var(--warning)',
              color: webhookStatus?.configured ? 'var(--success)' : 'var(--warning)'
            }}
          >
            {webhookStatus?.configured ? 'Secret configured' : 'Self-test mode (no GITHUB_WEBHOOK_SECRET)'}
          </span>
        </div>

        {repos.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              aria-label="Webhook target repository"
              value={simRepo}
              onChange={(e) => setSimRepo(e.target.value)}
              className="rounded-[6px] border px-2 py-1"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              {repos.map((r) => (
                <option key={r.id} value={r.fullName}>
                  {r.fullName}
                </option>
              ))}
            </select>
            <select
              aria-label="Webhook event type"
              value={simEvent}
              onChange={(e) => setSimEvent(e.target.value as typeof simEvent)}
              className="rounded-[6px] border px-2 py-1"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              <option value="issues">issues</option>
              <option value="pull_request">pull_request</option>
              <option value="pull_request_review">pull_request_review (approved)</option>
              <option value="check_run">check_run (passing)</option>
              <option value="ping">ping</option>
            </select>
            <input
              type="number"
              min={1}
              aria-label="Webhook issue or PR number"
              value={simNumber}
              onChange={(e) => setSimNumber(e.target.value)}
              className="w-20 rounded-[6px] border px-2 py-1 font-mono"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void simulateWebhook()}
              className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Simulate signed webhook
            </button>
          </div>
        )}

        {webhookStatus && (webhookStatus.recentDeliveries.length > 0 || webhookStatus.recentEvents.length > 0) && (
          <div className="text-[11px] flex flex-wrap gap-3" style={{ color: 'var(--text-secondary)' }}>
            <span>Recent deliveries: <strong>{webhookStatus.recentDeliveries.length}</strong></span>
            <span>Webhook audit events: <strong>{webhookStatus.recentEvents.length}</strong></span>
          </div>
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
              const isDecisionOpen = Boolean(decisionOpenByObj[obj.id])
              const detailsEnvelope = detailsByObj[obj.id]
              const isLoadingDetails = Boolean(loadingDetailsByObj[obj.id])
              const detailsError = detailsErrorByObj[obj.id]
              const repo = repoById.get(obj.repoId)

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
                      <button
                        type="button"
                        disabled={!effectiveProjectId}
                        onClick={() =>
                          setDecisionOpenByObj((prev) => ({ ...prev, [obj.id]: !isDecisionOpen }))
                        }
                        className="px-2.5 py-1 rounded-[6px] border cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                      >
                        Capture decision
                      </button>
                      <select
                        aria-label={`Assign agent for #${obj.number}`}
                        value={agentTargetByObj[obj.id] ?? ''}
                        onChange={(e) =>
                          setAgentTargetByObj((prev) => ({ ...prev, [obj.id]: e.target.value }))
                        }
                        className="rounded-[6px] border px-2 py-1 text-xs"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      >
                        <option value="">Assign agent…</option>
                        {agents.map((agent) => (
                          <option key={agent.id} value={agent.id}>
                            {agent.displayName}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy || !agentTargetByObj[obj.id] || !effectiveProjectId}
                        onClick={() => void assignAgent(obj)}
                        className="px-2.5 py-1 rounded-[6px] border cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                      >
                        Assign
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

                  {isDecisionOpen && (
                    <div
                      className="rounded-[6px] border p-3 space-y-2"
                      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                    >
                      <input
                        type="text"
                        aria-label={`Decision title for #${obj.number}`}
                        value={decisionTitleByObj[obj.id] ?? ''}
                        onChange={(e) =>
                          setDecisionTitleByObj((prev) => ({ ...prev, [obj.id]: e.target.value }))
                        }
                        placeholder="Decision summary…"
                        className="w-full rounded-[6px] border px-2.5 py-1 text-xs"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                      <textarea
                        rows={2}
                        aria-label={`Decision rationale for #${obj.number}`}
                        value={decisionBodyByObj[obj.id] ?? ''}
                        onChange={(e) =>
                          setDecisionBodyByObj((prev) => ({ ...prev, [obj.id]: e.target.value }))
                        }
                        placeholder="Engineering rationale, trade-offs, and scope…"
                        className="w-full rounded-[6px] border px-2.5 py-1 text-xs"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={Boolean(decisionArchiveByObj[obj.id])}
                            onChange={(e) =>
                              setDecisionArchiveByObj((prev) => ({ ...prev, [obj.id]: e.target.checked }))
                            }
                          />
                          Publish directly to Persistent Archive
                        </label>
                        <button
                          type="button"
                          disabled={busy || !decisionTitleByObj[obj.id]?.trim()}
                          onClick={() => void captureDecision(obj)}
                          className="px-2.5 py-1 rounded-[6px] text-white cursor-pointer disabled:opacity-50"
                          style={{ backgroundColor: 'var(--accent)' }}
                        >
                          Save decision
                        </button>
                      </div>
                    </div>
                  )}

                  {repo && (
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        aria-label={`GitHub comment for #${obj.number}`}
                        value={commentByObj[obj.id] ?? ''}
                        onChange={(e) =>
                          setCommentByObj((prev) => ({ ...prev, [obj.id]: e.target.value }))
                        }
                        placeholder={`Post comment to ${repo.fullName}#${obj.number}…`}
                        className="flex-1 rounded-[6px] border px-2.5 py-1 text-xs"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                      <button
                        type="button"
                        disabled={busy || !commentByObj[obj.id]?.trim()}
                        onClick={() => void postCommentAction(obj)}
                        className="px-2.5 py-1 rounded-[6px] border cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                      >
                        Post comment
                      </button>
                    </div>
                  )}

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
