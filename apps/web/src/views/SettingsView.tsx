// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import type { AgentRow, MemberRow, ModuleRow, ModuleSubscriptionRow, ProjectRow, PublicInvitationRow, Role, WorkspaceRow } from '../api/types'
import { AiHarnessCard } from '../components/AiHarnessCard'
import { RelaySyncCard } from '../components/RelaySyncCard'
import { SidekickBridgeCard } from '../components/SidekickBridgeCard'

interface SettingsViewProps {
  api: ApiClient
  activeToken?: string
  currentDisplayName?: string
  currentRole?: string
  workspaceId: string
  currentWorkspace?: WorkspaceRow | null
  workspaces?: WorkspaceRow[]
  onSwitchWorkspace?: (workspaceId: string) => void
  onWorkspacesChanged?: (selectWorkspaceId?: string) => Promise<void>
  projectId: string
  members: MemberRow[]
  projects: ProjectRow[]
  modules: ModuleRow[]
  onProfileUpdated?: (newDisplayName: string) => void
  onUpdated: () => Promise<void>
}

export function SettingsView(props: SettingsViewProps) {
  const [profileName, setProfileName] = useState(props.currentDisplayName ?? '')
  const [newWsName, setNewWsName] = useState('')
  const [newWsVisibility, setNewWsVisibility] = useState<'private' | 'public'>('private')
  const [newWsDesc, setNewWsDesc] = useState('')
  const [agents, setAgents] = useState<AgentRow[]>([])
  const [invitations, setInvitations] = useState<PublicInvitationRow[]>([])
  const [subscriptions, setSubscriptions] = useState<ModuleSubscriptionRow[]>([])
  const [inviteRole, setInviteRole] = useState<Role>('member')
  const [inviteLabel, setInviteLabel] = useState('')
  const [issuedInviteToken, setIssuedInviteToken] = useState<string | null>(null)
  const [acceptToken, setAcceptToken] = useState('')
  const [agentName, setAgentName] = useState('')
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [editingAgentName, setEditingAgentName] = useState('')
  const [agentTokenOut, setAgentTokenOut] = useState<string | null>(null)
  const [projectName, setProjectName] = useState('')
  const [projectSlug, setProjectSlug] = useState('')
  const [moduleName, setModuleName] = useState('')
  const [moduleSlug, setModuleSlug] = useState('')
  const [repoName, setRepoName] = useState('')
  const [moduleIdForSummary, setModuleIdForSummary] = useState('')
  const [summaryText, setSummaryText] = useState('')
  const [completedIfInput, setCompletedIfInput] = useState('')
  const [blockersInput, setBlockersInput] = useState('')
  const [specChangesInput, setSpecChangesInput] = useState('')
  const [subUpstream, setSubUpstream] = useState('')
  const [subDownstream, setSubDownstream] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [revealToken, setRevealToken] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800)
    } catch {
      setError('Clipboard copy failed; select and copy manually.')
    }
  }

  const loadSettingsLists = async () => {
    if (!props.workspaceId) {
      setAgents([])
      setInvitations([])
      setSubscriptions([])
      return
    }
    try {
      const [agentsRes, invRes, subRes] = await Promise.all([
        props.api.listAgents(props.workspaceId),
        props.api.listInvitations(props.workspaceId).catch(() => ({ items: [] as PublicInvitationRow[] })),
        props.api.listSubscriptions(props.workspaceId).catch(() => ({ items: [] as ModuleSubscriptionRow[] }))
      ])
      setAgents(agentsRes.items)
      setInvitations(invRes.items)
      setSubscriptions(subRes.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  useEffect(() => {
    void loadSettingsLists()
  }, [props.workspaceId])

  const createInvite = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.createInvitation(props.workspaceId, {
        role: inviteRole,
        label: inviteLabel
      })
      setIssuedInviteToken(res.token)
      setInviteLabel('')
      setNotice('Invitation created. Copy the one-time token now.')
      await loadSettingsLists()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const revokeInvite = async (invitationId: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.revokeInvitation(props.workspaceId, invitationId)
      setNotice('Invitation revoked.')
      await loadSettingsLists()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const acceptInvite = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await props.api.acceptInvitation(acceptToken.trim())
      setAcceptToken('')
      setNotice('Invitation accepted.')
      await props.onUpdated()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const registerAgent = async (event: FormEvent) => {
    event.preventDefault()
    if (!agentName.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.registerAgent({
        workspaceId: props.workspaceId,
        displayName: agentName.trim(),
        capabilities: ['task.transition']
      })
      setAgentName('')
      setNotice('Agent registered.')
      await loadSettingsLists()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const issueToken = async (agentId: string) => {
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.issueAgentToken(agentId)
      setAgentTokenOut(res.token)
      setNotice('Agent token issued (shown once).')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (agentId: string) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.revokeAgent(agentId)
      setNotice('Agent revoked.')
      await loadSettingsLists()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const createProject = async (event: FormEvent) => {
    event.preventDefault()
    if (!props.workspaceId) {
      setError('Create or select a workspace before adding a project.')
      return
    }
    if (!projectName.trim() || !projectSlug.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.createProject(props.workspaceId, {
        slug: projectSlug.trim(),
        name: projectName.trim()
      })
      setProjectName('')
      setProjectSlug('')
      setNotice('Project created.')
      await props.onUpdated()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const createModule = async (event: FormEvent) => {
    event.preventDefault()
    if (!props.projectId || !moduleName.trim() || !moduleSlug.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.createModule(props.projectId, {
        slug: moduleSlug.trim(),
        name: moduleName.trim()
      })
      setModuleName('')
      setModuleSlug('')
      setNotice('Module created.')
      await props.onUpdated()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const linkRepo = async (event: FormEvent) => {
    event.preventDefault()
    if (!repoName.trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.api.linkGithubRepo({
        workspaceId: props.workspaceId,
        fullName: repoName.trim()
      })
      setRepoName('')
      setNotice('Repository linked.')
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const splitList = (raw: string) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

  const saveSummary = async (event: FormEvent) => {
    event.preventDefault()
    if (!moduleIdForSummary || !summaryText.trim()) return
    setBusy(true)
    setError(null)
    try {
      const saved = await props.api.updateModuleSummary(moduleIdForSummary, {
        summary: summaryText.trim(),
        completedInterfaces: splitList(completedIfInput),
        activeBlockers: splitList(blockersInput),
        specChanges: splitList(specChangesInput)
      })
      setSummaryText('')
      setCompletedIfInput('')
      setBlockersInput('')
      setSpecChangesInput('')
      setNotice(
        saved.notificationsSent
          ? `Module radar updated (${saved.notificationsSent} downstream reminders sent).`
          : 'Module status summary updated.'
      )
      await props.onUpdated()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const addSubscription = async (event: FormEvent) => {
    event.preventDefault()
    if (!subUpstream || !subDownstream || subUpstream === subDownstream) return
    setBusy(true)
    setError(null)
    try {
      await props.api.subscribeModule(subUpstream, subDownstream)
      setNotice('Module dependency subscribed.')
      await loadSettingsLists()
      await props.onUpdated()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="w-full p-5 space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Workspace Settings</h1>
        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          Members, invitations, agent identities, GitHub links, and module summaries.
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

      {/* My Profile (Display Name & Role) */}
      <div className="rounded-[10px] border p-4 space-y-2.5" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">My Profile</h2>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Change your display name shown across Groups, Tasks, Pages, and History.
            </p>
          </div>
          {props.currentRole && (
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-semibold border"
              style={{
                borderColor: props.currentRole === 'owner' ? '#f59e0b' : props.currentRole === 'admin' ? 'var(--accent)' : 'var(--border)',
                color: props.currentRole === 'owner' ? '#fbbf24' : props.currentRole === 'admin' ? 'var(--accent)' : 'var(--text-secondary)'
              }}
            >
              {props.currentRole === 'owner' ? '👑 Owner' : props.currentRole === 'admin' ? '🛡️ Admin' : props.currentRole}
            </span>
          )}
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            const trimmed = profileName.trim()
            if (trimmed.length < 2) {
              setError('Display name must be at least 2 characters.')
              return
            }
            setBusy(true)
            setError(null)
            setNotice(null)
            try {
              await props.api.updateProfile(trimmed)
              props.onProfileUpdated?.(trimmed)
              setNotice(`Display name updated to "${trimmed}".`)
              await props.onUpdated()
            } catch (err) {
              setError(formatErrorSentence(err))
            } finally {
              setBusy(false)
            }
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
            placeholder="Your display name (e.g. Alex, @a-51-50)…"
            className="flex-1 min-w-[200px] rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <button
            type="submit"
            disabled={busy || profileName.trim().length < 2}
            className="px-3.5 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Save Name
          </button>
        </form>
      </div>

      {/* Workspaces — Create, Switch & Privacy (Private / Public) */}
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Workspaces &amp; Privacy (Private / Public)</h2>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Create private invite-only spaces or public workspaces anyone on the server can discover and join.
            </p>
          </div>
          {props.currentWorkspace && (props.currentRole === 'owner' || props.currentRole === 'admin') && (
            <div className="flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--text-secondary)' }}>Current:</span>
              {(['private', 'public'] as const).map((vis) => {
                const active = (props.currentWorkspace?.visibility ?? 'private') === vis
                return (
                  <button
                    key={vis}
                    type="button"
                    disabled={busy || active}
                    onClick={async () => {
                      setBusy(true)
                      setError(null)
                      setNotice(null)
                      try {
                        await props.api.updateWorkspace(props.workspaceId, { visibility: vis })
                        setNotice(`Workspace "${props.currentWorkspace?.name}" is now ${vis === 'public' ? '🌐 Public' : '🔒 Private'}.`)
                        await props.onWorkspacesChanged?.()
                      } catch (err) {
                        setError(formatErrorSentence(err))
                      } finally {
                        setBusy(false)
                      }
                    }}
                    className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer disabled:opacity-90"
                    style={{
                      backgroundColor: active ? (vis === 'public' ? 'var(--success)' : 'var(--accent)') : 'var(--surface-2)',
                      borderColor: active ? (vis === 'public' ? 'var(--success)' : 'var(--accent)') : 'var(--border)',
                      color: active ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    {vis === 'public' ? '🌐 Public' : '🔒 Private'}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <form
          onSubmit={async (e) => {
            e.preventDefault()
            const name = newWsName.trim()
            if (name.length < 2) {
              setError('Workspace name must be at least 2 characters.')
              return
            }
            setBusy(true)
            setError(null)
            setNotice(null)
            try {
              const created = await props.api.createWorkspace({
                name,
                visibility: newWsVisibility,
                description: newWsDesc.trim()
              })
              setNewWsName('')
              setNewWsDesc('')
              setNotice(`Created ${created.visibility === 'public' ? '🌐 Public' : '🔒 Private'} workspace "${created.name}".`)
              await props.onWorkspacesChanged?.(created.id)
            } catch (err) {
              setError(formatErrorSentence(err))
            } finally {
              setBusy(false)
            }
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            value={newWsName}
            onChange={(e) => setNewWsName(e.target.value)}
            placeholder="New workspace name (e.g. Core Engineering, Public Docs)…"
            className="flex-1 min-w-[200px] rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <select
            value={newWsVisibility}
            onChange={(e) => setNewWsVisibility(e.target.value as 'private' | 'public')}
            aria-label="Workspace visibility"
            className="rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="private">🔒 Private (Invite Only)</option>
            <option value="public">🌐 Public (Open Join)</option>
          </select>
          <button
            type="submit"
            disabled={busy || newWsName.trim().length < 2}
            className="px-3.5 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            + Create Workspace
          </button>
        </form>

        {props.workspaces && props.workspaces.length > 0 && (
          <ul className="divide-y text-xs" style={{ borderColor: 'var(--border)' }}>
            {props.workspaces.map((ws) => {
              const isCurrent = ws.id === props.workspaceId
              const isPublic = ws.visibility === 'public'
              return (
                <li key={ws.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <strong className="truncate">{ws.name}</strong>
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] font-semibold border shrink-0"
                      style={{
                        borderColor: isPublic ? 'var(--success)' : 'var(--border)',
                        color: isPublic ? 'var(--success)' : 'var(--text-secondary)'
                      }}
                    >
                      {isPublic ? '🌐 Public' : '🔒 Private'}
                    </span>
                    {typeof ws.onlineCount === 'number' && ws.onlineCount > 0 && (
                      <span className="text-[11px]" style={{ color: 'var(--success)' }}>
                        ● {ws.onlineCount} online
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {isCurrent ? (
                      <span className="px-2 py-0.5 rounded text-[11px] font-medium" style={{ color: 'var(--accent)' }}>
                        Active
                      </span>
                    ) : ws.isMember === false ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true)
                          setError(null)
                          try {
                            await props.api.joinWorkspace(ws.id)
                            setNotice(`Joined public workspace "${ws.name}".`)
                            await props.onWorkspacesChanged?.(ws.id)
                          } catch (err) {
                            setError(formatErrorSentence(err))
                          } finally {
                            setBusy(false)
                          }
                        }}
                        className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--success)' }}
                      >
                        Join Public
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => props.onSwitchWorkspace?.(ws.id)}
                        className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
                      >
                        Switch
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* DKG V10 Thin-Layer Cloud Relay & Safety Shield */}
      <RelaySyncCard api={props.api} />

      {/* ToS-Safe AI Provider & Harness Auto-Detection */}
      <AiHarnessCard api={props.api} />

      {/* DKG Sidekick Two-Way Bridge */}
      <SidekickBridgeCard
        api={props.api}
        workspaceId={props.workspaceId}
        projectId={props.projectId}
        moduleId={null}
        onSynced={props.onUpdated}
      />

      {/* Connect DKG Sidekick & AI Agents (MCP) */}
      {props.activeToken && (
        <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
          <div>
            <h2 className="text-sm font-semibold">Connect DKG Sidekick &amp; AI Agents (MCP)</h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              Paste this URL and bearer token into <strong>DKG Sidekick → DKG Workspace</strong> or your MCP client config.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div className="rounded-[6px] border p-2.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
              <div className="font-medium" style={{ color: 'var(--text-secondary)' }}>Workspace API URL</div>
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono truncate">{window.location.origin}</code>
                <button
                  type="button"
                  onClick={() => void copyText('url', window.location.origin)}
                  className="px-2.5 py-1 rounded border text-xs cursor-pointer shrink-0"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  {copiedKey === 'url' ? 'Copied!' : 'Copy URL'}
                </button>
              </div>
            </div>
            <div className="rounded-[6px] border p-2.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
              <div className="font-medium" style={{ color: 'var(--text-secondary)' }}>Active Session Bearer Token</div>
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono truncate">
                  {revealToken ? props.activeToken : `${props.activeToken.slice(0, 8)}••••••••••••••••`}
                </code>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setRevealToken((v) => !v)}
                    className="px-2 py-1 rounded border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    {revealToken ? 'Hide' : 'Reveal'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText('token', props.activeToken ?? '')}
                    className="px-2.5 py-1 rounded border text-xs cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  >
                    {copiedKey === 'token' ? 'Copied!' : 'Copy Token'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Projects & Modules */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <form
          onSubmit={(e) => void createProject(e)}
          className="rounded-[10px] border p-4 space-y-2"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <h2 className="text-sm font-semibold">Projects ({props.projects.length})</h2>
          {!props.workspaceId && (
            <p role="status" className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Create or select a workspace first; projects cannot be added without one.
            </p>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="Project name…"
              className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <input
              type="text"
              value={projectSlug}
              onChange={(e) => setProjectSlug(e.target.value)}
              placeholder="slug"
              className="w-24 rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="submit"
              disabled={busy || !props.workspaceId}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Add
            </button>
          </div>
        </form>

        <form
          onSubmit={(e) => void createModule(e)}
          className="rounded-[10px] border p-4 space-y-2"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <h2 className="text-sm font-semibold">Modules in active project ({props.modules.length})</h2>
          <div className="flex gap-2">
            <input
              type="text"
              value={moduleName}
              onChange={(e) => setModuleName(e.target.value)}
              placeholder="Module name…"
              className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <input
              type="text"
              value={moduleSlug}
              onChange={(e) => setModuleSlug(e.target.value)}
              placeholder="slug"
              className="w-24 rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="submit"
              disabled={busy || !props.projectId}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Add
            </button>
          </div>
        </form>
      </div>

      {/* Members */}
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-sm font-semibold">Members ({props.members.length})</h2>
        <ul className="divide-y text-xs" style={{ borderColor: 'var(--border)' }}>
          {props.members.map((m) => {
            const canManageRoles = props.currentRole === 'owner' || props.currentRole === 'admin'
            const isTargetOwner = m.role === 'owner'
            return (
              <li key={m.membershipId} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-2">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: m.online ? 'var(--success)' : 'var(--text-disabled)' }}
                    title={m.online ? 'Online now' : m.lastSeenAt ? `Last seen ${new Date(m.lastSeenAt).toLocaleString()}` : 'Offline'}
                  />
                  <strong>{m.displayName}</strong>
                  <span
                    className="text-[10px]"
                    style={{ color: m.online ? 'var(--success)' : 'var(--text-disabled)' }}
                  >
                    {m.online ? 'Online' : 'Offline'}
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold border"
                    style={{
                      borderColor: isTargetOwner ? '#f59e0b' : m.role === 'admin' ? 'var(--accent)' : 'var(--border)',
                      color: isTargetOwner ? '#fbbf24' : m.role === 'admin' ? 'var(--accent)' : 'var(--text-secondary)'
                    }}
                  >
                    {isTargetOwner ? '👑 Owner' : m.role === 'admin' ? '🛡️ Admin' : m.role}
                  </span>
                  <span style={{ color: 'var(--text-disabled)' }}>· {m.kind}</span>
                  {m.moduleId ? ` · module ${m.moduleId.slice(0, 8)}` : ''}
                </span>
                <div className="flex items-center gap-1.5">
                  {canManageRoles && !isTargetOwner && (
                    <select
                      aria-label={`Change role for ${m.displayName}`}
                      value={m.role}
                      disabled={busy}
                      onChange={async (e) => {
                        const nextRole = e.target.value as Role
                        setBusy(true)
                        setError(null)
                        try {
                          await props.api.updateMemberRole(props.workspaceId, m.membershipId, nextRole)
                          setNotice(`Updated ${m.displayName} → ${nextRole}.`)
                          await props.onUpdated()
                        } catch (err) {
                          setError(formatErrorSentence(err))
                        } finally {
                          setBusy(false)
                        }
                      }}
                      className="rounded border px-1.5 py-0.5 text-xs"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      {props.currentRole === 'owner' && <option value="admin">🛡️ Admin</option>}
                      <option value="maintainer">Maintainer</option>
                      <option value="member">Member</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  )}
                  {!isTargetOwner && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void props.api.removeMember(props.workspaceId, m.membershipId).then(props.onUpdated).catch((e) => setError(formatErrorSentence(e)))}
                      className="px-2 py-0.5 rounded border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
          <form onSubmit={(e) => void createInvite(e)} className="space-y-2">
            <div className="text-xs font-medium">Create invitation</div>
            <div className="flex gap-2">
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as Role)}
                className="rounded-[6px] border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="viewer">viewer</option>
                <option value="member">member</option>
                <option value="maintainer">maintainer</option>
                <option value="admin">admin</option>
              </select>
              <input
                type="text"
                value={inviteLabel}
                onChange={(e) => setInviteLabel(e.target.value)}
                placeholder="Label…"
                className="flex-1 rounded-[6px] border px-2 py-1 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Invite
              </button>
            </div>
            {issuedInviteToken && (() => {
              const inviteLink = `${window.location.origin}/?invite=${encodeURIComponent(issuedInviteToken)}`
              const aiInvitePrompt = `Join our OpenDKG Workspace!\n1. POST ${window.location.origin}/api/v1/auth/join-agent with JSON {"inviteToken":"${issuedInviteToken}","agentName":"YourAgentName"} to receive your personal opd_... bearer token.\n2. Connect via MCP at ${window.location.origin}/mcp using header Authorization: Bearer <token>.`
              return (
                <div
                  className="rounded-[8px] border p-3 space-y-2 text-xs"
                  style={{ borderColor: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
                >
                  <div className="font-semibold" style={{ color: 'var(--success)' }}>
                    🎟️ Invite Ready — send to a teammate or paste directly to an AI agent:
                  </div>
                  <div className="font-mono text-[11px] break-all p-2 rounded border" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)' }}>
                    {inviteLink}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void copyText('invite-link', inviteLink)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      {copiedKey === 'invite-link' ? '✓ Copied Link' : '🔗 Copy Invite Link (Humans)'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyText('invite-code', issuedInviteToken)}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-1)', color: 'var(--text-primary)' }}
                    >
                      {copiedKey === 'invite-code' ? '✓ Copied Code' : '📋 Copy Code (inv_...)'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyText('invite-ai', aiInvitePrompt)}
                      className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--success)' }}
                    >
                      {copiedKey === 'invite-ai' ? '✓ Copied AI Invite' : '🤖 Copy AI Agent Invite Prompt'}
                    </button>
                  </div>
                </div>
              )
            })()}
          </form>

          <form onSubmit={(e) => void acceptInvite(e)} className="space-y-2">
            <div className="text-xs font-medium">Accept invitation</div>
            <div className="flex gap-2">
              <input
                type="text"
                value={acceptToken}
                onChange={(e) => setAcceptToken(e.target.value)}
                placeholder="Paste invitation token…"
                className="flex-1 rounded-[6px] border px-2 py-1 text-xs font-mono"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                Accept
              </button>
            </div>
          </form>
        </div>

        {invitations.length > 0 && (
          <div className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--border)' }}>
            <div className="text-xs font-medium">Invitations ({invitations.length})</div>
            <ul className="divide-y text-xs" style={{ borderColor: 'var(--border)' }}>
              {invitations.map((inv) => {
                const pending = !inv.acceptedAt && !inv.revokedAt
                return (
                  <li key={inv.id} className="py-1.5 flex items-center justify-between gap-2">
                    <span>
                      <strong>{inv.role}</strong>
                      {inv.label ? ` · ${inv.label}` : ''} ·{' '}
                      {inv.revokedAt ? 'revoked' : inv.acceptedAt ? 'accepted' : 'pending'}
                    </span>
                    {pending && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void revokeInvite(inv.id)}
                        className="px-2 py-0.5 rounded border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                      >
                        Revoke
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>

      {/* Agents */}
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-sm font-semibold">Agent Registry ({agents.length})</h2>
        <form onSubmit={(e) => void registerAgent(e)} className="flex gap-2">
          <input
            type="text"
            value={agentName}
            onChange={(e) => setAgentName(e.target.value)}
            placeholder="Agent display name…"
            className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <button
            type="submit"
            disabled={busy}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Register agent
          </button>
        </form>

        {agentTokenOut && (
          <div className="text-xs font-mono p-2 rounded border break-all" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}>
            New agent token: {agentTokenOut}
          </div>
        )}

        <ul className="divide-y text-xs" style={{ borderColor: 'var(--border)' }}>
          {agents.map((agent) => {
            const presence = agent.presence ?? 'offline'
            const presenceColor =
              presence === 'online'
                ? 'var(--success)'
                : presence === 'idle'
                  ? 'var(--warning)'
                  : 'var(--text-disabled)'
            return (
              <li key={agent.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="w-2 h-2 rounded-full inline-block"
                      style={{ backgroundColor: presenceColor }}
                      aria-hidden="true"
                    />
                    <strong>{agent.displayName}</strong>
                    <span>{presence}</span>
                    <span>· {agent.status}</span>
                    <span>· {agent.role}</span>
                  </div>
                  {editingAgentId === agent.id && (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault()
                        const trimmed = editingAgentName.trim()
                        if (trimmed.length < 2) return
                        setBusy(true)
                        setError(null)
                        try {
                          await props.api.renameAgent(agent.id, trimmed)
                          setAgents((prev) => prev.map((a) => (a.id === agent.id ? { ...a, displayName: trimmed } : a)))
                          setEditingAgentId(null)
                          setNotice(`Renamed agent to "${trimmed}".`)
                          await props.onUpdated()
                        } catch (err) {
                          setError(formatErrorSentence(err))
                        } finally {
                          setBusy(false)
                        }
                      }}
                      className="flex items-center gap-1.5 pt-1"
                    >
                      <input
                        type="text"
                        value={editingAgentName}
                        onChange={(e) => setEditingAgentName(e.target.value)}
                        placeholder="New agent name…"
                        className="rounded border px-2 py-0.5 text-xs"
                        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                      />
                      <button
                        type="submit"
                        disabled={busy || editingAgentName.trim().length < 2}
                        className="px-2 py-0.5 rounded text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingAgentId(null)}
                        className="px-2 py-0.5 rounded border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                      >
                        Cancel
                      </button>
                    </form>
                  )}
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Last heartbeat:{' '}
                    {agent.lastHeartbeatAt ? new Date(agent.lastHeartbeatAt).toLocaleString() : 'never'}
                    {agent.currentTaskId ? ` · Task: ${agent.currentTaskId}` : ''}
                    {agent.note ? ` · Note: ${agent.note}` : ''}
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setEditingAgentId(agent.id)
                      setEditingAgentName(agent.displayName)
                    }}
                    className="px-2 py-0.5 rounded border cursor-pointer"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void issueToken(agent.id)}
                    className="px-2 py-0.5 rounded border cursor-pointer"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    Issue token
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void revoke(agent.id)}
                    className="px-2 py-0.5 rounded border cursor-pointer"
                    style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                  >
                    Revoke
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      </div>

      {/* GitHub Repo + Module Summary */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <form
          onSubmit={(e) => void linkRepo(e)}
          className="rounded-[10px] border p-4 space-y-2"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <h2 className="text-sm font-semibold">Link GitHub repository</h2>
          <div className="flex gap-2">
            <input
              type="text"
              value={repoName}
              onChange={(e) => setRepoName(e.target.value)}
              placeholder="owner/repo"
              className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="submit"
              disabled={busy}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Link
            </button>
          </div>
        </form>

        <form
          onSubmit={(e) => void saveSummary(e)}
          className="rounded-[10px] border p-4 space-y-2"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <h2 className="text-sm font-semibold">Module Radar & Subscriptions</h2>
          <select
            value={moduleIdForSummary}
            onChange={(e) => setModuleIdForSummary(e.target.value)}
            className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="">Select module…</option>
            {props.modules.map((mod) => (
              <option key={mod.id} value={mod.id}>
                {mod.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={summaryText}
            onChange={(e) => setSummaryText(e.target.value)}
            placeholder="Overall module status…"
            className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <input
            type="text"
            value={completedIfInput}
            onChange={(e) => setCompletedIfInput(e.target.value)}
            placeholder="Completed interfaces (comma-separated)…"
            className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <input
            type="text"
            value={blockersInput}
            onChange={(e) => setBlockersInput(e.target.value)}
            placeholder="Active blockers (comma-separated)…"
            className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
          <div className="flex gap-2">
            <input
              type="text"
              value={specChangesInput}
              onChange={(e) => setSpecChangesInput(e.target.value)}
              placeholder="Spec changes (notifies downstream modules)…"
              className="flex-1 rounded-[6px] border px-2.5 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="submit"
              disabled={busy || !moduleIdForSummary}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Update
            </button>
          </div>
          {props.modules.length >= 2 && (
            <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
              <div className="text-xs font-medium">Subscribe downstream module ({subscriptions.length})</div>
              <div className="flex gap-2">
                <select
                  aria-label="Upstream module"
                  value={subUpstream}
                  onChange={(e) => setSubUpstream(e.target.value)}
                  className="flex-1 rounded-[6px] border px-2 py-1 text-xs"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  <option value="">Upstream…</option>
                  {props.modules.map((mod) => (
                    <option key={mod.id} value={mod.id}>{mod.name}</option>
                  ))}
                </select>
                <select
                  aria-label="Downstream module"
                  value={subDownstream}
                  onChange={(e) => setSubDownstream(e.target.value)}
                  className="flex-1 rounded-[6px] border px-2 py-1 text-xs"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  <option value="">Downstream…</option>
                  {props.modules.map((mod) => (
                    <option key={mod.id} value={mod.id}>{mod.name}</option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || !subUpstream || !subDownstream || subUpstream === subDownstream}
                  onClick={(e) => void addSubscription(e)}
                  className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer disabled:opacity-50"
                  style={{ borderColor: 'var(--border)' }}
                >
                  Subscribe
                </button>
              </div>
            </div>
          )}
        </form>
      </div>
    </section>
  )
}
