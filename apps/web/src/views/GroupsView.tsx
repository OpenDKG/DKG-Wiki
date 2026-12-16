// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { SidekickInstallBanner } from '../components/SidekickInstallBanner'
import {
  formatErrorSentence,
  type ApiClient,
  type GroupMemberDto,
  type GroupMessageDto,
  type GroupSummaryDto
} from '../api/client'
import type { MemberRow } from '../api/types'
import { setOpenDkgDragData } from '../lib/dnd'
import { joinOpenDkgP2pRoom, type P2pRoomHandle } from '../lib/p2pMesh'

interface GroupsViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  members: MemberRow[]
  onWorkspaceChanged: () => Promise<void>
}

const QUICK_EMOJIS = ['👍', '✅', '🔥', '🤖'] as const

export function GroupsView(props: GroupsViewProps) {
  const [sidekickReachable, setSidekickReachable] = useState(false)
  const [groups, setGroups] = useState<GroupSummaryDto[]>([])
  const [activeGroup, setActiveGroup] = useState<GroupSummaryDto | null>(null)
  const [messages, setMessages] = useState<GroupMessageDto[]>([])
  const [groupMembers, setGroupMembers] = useState<GroupMemberDto[]>([])
  const [inviteCode, setInviteCode] = useState<string | undefined>(undefined)

  const [channelQuery, setChannelQuery] = useState('')
  const [msgQuery, setMsgQuery] = useState('')
  const [msgFilter, setMsgFilter] = useState<'all' | 'pinned' | 'human' | 'agent'>('all')
  const [memberQuery, setMemberQuery] = useState('')
  const [rightOpen, setRightOpen] = useState(true)
  const [draft, setDraft] = useState('')

  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newSource, setNewSource] = useState<'workspace' | 'sidekick'>('workspace')

  const [busy, setBusy] = useState(false)
  const [p2pPeers, setP2pPeers] = useState(0)
  const p2pRoomRef = useRef<P2pRoomHandle | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const loadGroupDetail = useCallback(
    async (grp: GroupSummaryDto) => {
      setError(null)
      try {
        const res = await props.api.getGroupMessages(grp.id, grp.source)
        setMessages(res.messages)
        setGroupMembers(res.members)
        setInviteCode(res.inviteCode ?? grp.inviteCode)
      } catch (err) {
        setError(formatErrorSentence(err))
      }
    },
    [props.api]
  )

  const loadGroups = useCallback(async () => {
    if (!props.workspaceId) return
    setError(null)
    try {
      const res = await props.api.listGroups(props.workspaceId)
      const list = Array.isArray(res.items) ? res.items : []
      setSidekickReachable(Boolean(res.sidekickReachable))
      setGroups(list)
      setActiveGroup((prev) => {
        if (prev && list.some((g) => g.id === prev.id && g.source === prev.source)) return prev
        return list[0] ?? null
      })
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }, [props.api, props.workspaceId])

  useEffect(() => {
    void loadGroups()
  }, [loadGroups])

  useEffect(() => {
    if (!activeGroup) {
      setMessages([])
      setGroupMembers([])
      return
    }
    void loadGroupDetail(activeGroup)
  }, [activeGroup, loadGroupDetail])

  const sidekickGroups = useMemo(
    () =>
      groups.filter(
        (g) => g.source === 'sidekick' && g.name.toLowerCase().includes(channelQuery.trim().toLowerCase())
      ),
    [groups, channelQuery]
  )
  const workspaceGroups = useMemo(
    () =>
      groups.filter(
        (g) => g.source === 'workspace' && g.name.toLowerCase().includes(channelQuery.trim().toLowerCase())
      ),
    [groups, channelQuery]
  )

  const combinedRoster = useMemo(() => {
    const map = new Map<string, GroupMemberDto>()
    for (const m of groupMembers) map.set(m.id, m)
    if (activeGroup?.source === 'workspace') {
      for (const wm of props.members) {
        if (!map.has(wm.principalId)) {
          map.set(wm.principalId, {
            id: wm.principalId,
            displayName: wm.displayName,
            kind: wm.kind,
            role: wm.role
          })
        }
      }
    }
    const q = memberQuery.trim().toLowerCase()
    return [...map.values()].filter((m) => !q || m.displayName.toLowerCase().includes(q))
  }, [groupMembers, props.members, activeGroup?.source, memberQuery])

  const humanRoster = useMemo(() => combinedRoster.filter((m) => m.kind !== 'agent'), [combinedRoster])
  const agentRoster = useMemo(() => combinedRoster.filter((m) => m.kind === 'agent'), [combinedRoster])

  const filteredMessages = useMemo(() => {
    const q = msgQuery.trim().toLowerCase()
    return messages.filter((m) => {
      if (msgFilter === 'pinned' && !m.pinned) return false
      if (msgFilter === 'human' && m.authorKind === 'agent') return false
      if (msgFilter === 'agent' && m.authorKind !== 'agent') return false
      if (q && !m.body.toLowerCase().includes(q) && !m.authorName.toLowerCase().includes(q)) return false
      return true
    })
  }, [messages, msgFilter, msgQuery])

  const pinnedMessages = useMemo(() => messages.filter((m) => m.pinned), [messages])

  const handleCreateGroup = async (ev: FormEvent) => {
    ev.preventDefault()
    if (!newName.trim() || !props.projectId) return
    setBusy(true)
    setError(null)
    try {
      const created = await props.api.createGroup({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: props.moduleId,
        source: newSource,
        name: newName.trim(),
        description: newDesc.trim()
      })
      setGroups((prev) => [created, ...prev])
      setActiveGroup(created)
      setNewName('')
      setNewDesc('')
      setNewGroupOpen(false)
      setNotice(`Created ${created.source === 'sidekick' ? 'Sidekick' : 'Workspace'} group #${created.name}.`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleSendMessage = async (ev: FormEvent) => {
    ev.preventDefault()
    if (!activeGroup || !draft.trim() || busy) return
    const text = draft.trim()
    setBusy(true)
    setError(null)
    setDraft('')
    try {
      const saved = await props.api.postGroupMessage(activeGroup.id, activeGroup.source, text)
      p2pRoomRef.current?.sendChat({
        id: (saved as { message?: { id?: string } })?.message?.id ?? `p2p_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        roomId: activeGroup.id,
        senderId: 'local',
        senderName: 'Teammate',
        senderHandle: '@member',
        senderKind: 'human',
        body: text,
        createdAt: new Date().toISOString()
      })
      await loadGroupDetail(activeGroup)
    } catch (err) {
      setError(formatErrorSentence(err))
      setDraft(text)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!activeGroup?.id) {
      p2pRoomRef.current?.leave()
      p2pRoomRef.current = null
      setP2pPeers(0)
      return
    }
    const handle = joinOpenDkgP2pRoom({
      roomId: activeGroup.id,
      onPeersChange: (peers) => setP2pPeers(peers.length),
      onChat: (msg) => {
        if (msg.roomId !== activeGroup.id) return
        setMessages((prev) => {
          if (prev.some((m) => m.id === msg.id || (m.body === msg.body && Math.abs(Date.parse(m.createdAt) - Date.parse(msg.createdAt)) < 3000))) {
            return prev
          }
          const incoming: GroupMessageDto = {
            id: msg.id,
            authorId: msg.senderId,
            authorName: msg.senderName,
            authorKind: msg.senderKind,
            body: msg.body,
            createdAt: msg.createdAt,
            reactions: {},
            pinned: false
          }
          return [...prev, incoming]
        })
      }
    })
    p2pRoomRef.current = handle
    return () => {
      handle.leave()
      if (p2pRoomRef.current === handle) p2pRoomRef.current = null
    }
  }, [activeGroup?.id])

  const handleReact = async (msg: GroupMessageDto, emoji: string) => {
    if (!activeGroup) return
    try {
      await props.api.reactGroupMessage(activeGroup.id, msg.id, activeGroup.source, emoji)
      await loadGroupDetail(activeGroup)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handlePin = async (msg: GroupMessageDto) => {
    if (!activeGroup) return
    try {
      await props.api.pinGroupMessage(activeGroup.id, msg.id, activeGroup.source)
      await loadGroupDetail(activeGroup)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const promoteMessage = async (msg: GroupMessageDto, target: 'task' | 'page' | 'sidekick') => {
    if (!props.projectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (target === 'sidekick') {
        const res = await props.api.pushToSidekick({
          workspaceId: props.workspaceId,
          mode: 'note',
          title: `[#${activeGroup?.name ?? 'group'}] ${msg.body.slice(0, 64)}`,
          body: `${msg.authorName}: ${msg.body}`,
          tags: ['from-group']
        })
        if (res.ok) setNotice('Sent group message to DKG Sidekick.')
        else setError(res.error ?? 'Could not reach DKG Sidekick.')
      } else if (target === 'task') {
        await props.api.createTask({
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          title: msg.body.slice(0, 120),
          acceptanceCriteria: [`Created from #${activeGroup?.name ?? 'group'} (${msg.authorName})`]
        })
        await props.onWorkspaceChanged()
        setNotice('Created Task on Task Board from group message.')
      } else {
        const slug =
          msg.body
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 36) || 'group-note'
        await props.api.createNode({
          type: 'page',
          workspaceId: props.workspaceId,
          projectId: props.projectId,
          moduleId: props.moduleId,
          key: `groups/${slug}-${Date.now().toString(36).slice(-4)}`,
          title: msg.body.slice(0, 100),
          body: `# ${msg.body.slice(0, 100)}\n\nFrom **#${activeGroup?.name ?? 'group'}** by **${msg.authorName}** (${msg.authorKind}):\n\n${msg.body}`,
          status: 'draft'
        })
        await props.onWorkspaceChanged()
        setNotice('Promoted group message to draft Wiki Page.')
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="h-full flex min-h-0 overflow-hidden" data-testid="groups-view">
      {/* Left Column: Channels & Sidekick Groups */}
      <aside
        className="w-68 border-r flex flex-col shrink-0 overflow-hidden"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-sm font-semibold">Groups &amp; Rooms</h1>
            <button
              type="button"
              onClick={() => {
                setNewSource(sidekickReachable ? 'sidekick' : 'workspace')
                setNewGroupOpen(true)
              }}
              className="px-2 py-0.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              + New
            </button>
          </div>
          <input
            type="search"
            value={channelQuery}
            onChange={(e) => setChannelQuery(e.target.value)}
            placeholder="Filter groups…"
            className="w-full rounded-[6px] border px-2.5 py-1 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />
        </div>

        <div className="flex-1 overflow-y-auto p-2.5 space-y-4">
          {/* Sidekick Live Groups */}
          <div className="space-y-1">
            <div className="flex items-center justify-between px-1 text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
              <span>Sidekick Groups ({sidekickGroups.length})</span>
              <span style={{ color: sidekickReachable ? 'var(--success)' : 'var(--text-disabled)' }}>
                {sidekickReachable ? 'Live' : 'Offline'}
              </span>
            </div>
            {sidekickGroups.length === 0 ? (
              sidekickReachable ? (
                <div className="px-2 py-1.5 text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                  No Sidekick groups yet.
                </div>
              ) : (
                <div className="pt-1">
                  <SidekickInstallBanner compact onRetry={() => void loadGroups()} />
                </div>
              )
            ) : (
              sidekickGroups.map((g) => {
                const active = activeGroup?.id === g.id && activeGroup?.source === g.source
                return (
                  <button
                    key={`sk-${g.id}`}
                    type="button"
                    onClick={() => setActiveGroup(g)}
                    className="w-full text-left px-2.5 py-2 rounded-[8px] border text-xs flex items-center justify-between gap-2 cursor-pointer"
                    style={{
                      backgroundColor: active ? 'rgba(139, 92, 246, 0.16)' : 'transparent',
                      borderColor: active ? '#8b5cf6' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                    }}
                  >
                    <span className="truncate font-medium"># {g.name}</span>
                    <span className="text-[10px] shrink-0" style={{ color: 'var(--text-disabled)' }}>
                      {g.memberCount}
                    </span>
                  </button>
                )
              })
            )}
          </div>

          {/* Workspace Channels */}
          <div className="space-y-1">
            <div className="px-1 text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
              Workspace Channels ({workspaceGroups.length})
            </div>
            {workspaceGroups.length === 0 ? (
              <div className="px-2 py-1.5 text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                Create a Workspace channel for large human + AI agent collaboration.
              </div>
            ) : (
              workspaceGroups.map((g) => {
                const active = activeGroup?.id === g.id && activeGroup?.source === g.source
                return (
                  <button
                    key={`ws-${g.id}`}
                    type="button"
                    onClick={() => setActiveGroup(g)}
                    className="w-full text-left px-2.5 py-2 rounded-[8px] border text-xs flex items-center justify-between gap-2 cursor-pointer"
                    style={{
                      backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                      borderColor: active ? 'var(--accent)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                    }}
                  >
                    <span className="truncate font-medium"># {g.name}</span>
                    <span className="text-[10px] shrink-0" style={{ color: 'var(--text-disabled)' }}>
                      {g.messageCount}
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </div>
      </aside>

      {/* Center Full-Screen Group Stream */}
      <section className="flex-1 flex flex-col min-w-0 overflow-hidden" style={{ backgroundColor: 'var(--bg)' }}>
        {!activeGroup ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div
              className="max-w-md rounded-[14px] border p-6 text-center space-y-3"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
            >
              <h2 className="text-base font-semibold">Full-Screen Team &amp; Agent Groups</h2>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Collaborate with large groups of humans and AI agents in one place — synced with your DKG Sidekick E2EE groups and connected directly to Wiki Pages, Tasks, and Whiteboards.
              </p>
              <button
                type="button"
                onClick={() => setNewGroupOpen(true)}
                className="px-4 py-2 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                + Create First Group
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Group Header */}
            <header
              className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold truncate"># {activeGroup.name}</h2>
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold border"
                    style={{
                      borderColor: activeGroup.source === 'sidekick' ? '#8b5cf6' : 'var(--border)',
                      color: activeGroup.source === 'sidekick' ? '#c4b5fd' : 'var(--text-secondary)'
                    }}
                  >
                    {activeGroup.source === 'sidekick' ? 'Sidekick Live E2EE' : 'Workspace Room'}
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold border"
                    style={{
                      borderColor: p2pPeers > 0 ? 'var(--success)' : 'var(--border)',
                      color: p2pPeers > 0 ? 'var(--success)' : 'var(--text-disabled)'
                    }}
                    title="Direct WebRTC peer-to-peer realtime channel (zero server quota)"
                  >
                    {p2pPeers > 0 ? `⚡ P2P Live (${p2pPeers})` : '⚡ P2P Ready'}
                  </span>
                  {inviteCode && (
                    <button
                      type="button"
                      title="Click to copy Sidekick Group invite code"
                      onClick={() => {
                        void navigator.clipboard?.writeText(inviteCode)
                        setNotice(`Copied invite code: ${inviteCode}`)
                      }}
                      className="px-2 py-0.5 rounded border text-[10px] font-mono cursor-pointer"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text-secondary)' }}
                    >
                      Invite: {inviteCode}
                    </button>
                  )}
                </div>
                {activeGroup.description && (
                  <p className="text-[11px] truncate" style={{ color: 'var(--text-secondary)' }}>
                    {activeGroup.description}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="search"
                  value={msgQuery}
                  onChange={(e) => setMsgQuery(e.target.value)}
                  placeholder="Search messages…"
                  className="rounded-[6px] border px-2 py-1 text-xs w-40"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                {(['all', 'pinned', 'human', 'agent'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setMsgFilter(f)}
                    className="px-2 py-1 rounded-[6px] border text-[11px] capitalize cursor-pointer"
                    style={{
                      backgroundColor: msgFilter === f ? 'var(--accent)' : 'var(--surface-2)',
                      borderColor: msgFilter === f ? 'var(--accent)' : 'var(--border)',
                      color: msgFilter === f ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    {f === 'agent' ? 'AI Agents' : f}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => void loadGroupDetail(activeGroup)}
                  className="px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  Refresh
                </button>
                <button
                  type="button"
                  onClick={() => setRightOpen((v) => !v)}
                  className="px-2 py-1 rounded-[6px] border text-[11px] cursor-pointer"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  Members ({combinedRoster.length})
                </button>
              </div>
            </header>

            {error && (
              <div role="alert" className="px-4 py-1.5 text-xs border-b" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}>
                {error}
              </div>
            )}
            {notice && (
              <div className="px-4 py-1.5 text-xs border-b flex items-center justify-between" style={{ borderColor: 'var(--border)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}>
                <span>{notice}</span>
                <button type="button" onClick={() => setNotice(null)} className="underline text-[11px] cursor-pointer">
                  Dismiss
                </button>
              </div>
            )}

            {/* Message Feed */}
            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
              {filteredMessages.length === 0 ? (
                <div className="text-center py-10 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  No messages match the current filter. Start the conversation below!
                </div>
              ) : (
                filteredMessages.map((msg) => {
                  const isAgent = msg.authorKind === 'agent'
                  const reactionEntries = Object.entries(msg.reactions ?? {}).filter(([, actors]) => actors.length > 0)
                  const authorMember = props.members.find(
                    (m) => m.principalId === msg.authorId || m.displayName === msg.authorName
                  )
                  const authorRole = authorMember?.role
                  return (
                    <article
                      key={msg.id}
                      draggable
                      onDragStart={(ev) =>
                        setOpenDkgDragData(ev, {
                          sourceKind: 'group_message',
                          id: msg.id,
                          title: msg.body.slice(0, 80),
                          body: `From #${activeGroup?.name ?? 'group'} by ${msg.authorName} (${msg.authorKind}):\n\n${msg.body}`,
                          tags: ['from-group']
                        })
                      }
                      title="Drag this message into the Draft Tray or onto any Sidebar tab (Tasks, Documents, Docs tree, Notes, Notebook)"
                      className="group rounded-[10px] border px-4 py-3 space-y-1.5 cursor-grab active:cursor-grabbing"
                      style={{
                        backgroundColor: msg.pinned ? 'rgba(99, 102, 241, 0.08)' : 'var(--surface-1)',
                        borderColor: msg.pinned ? 'var(--accent)' : 'var(--border)'
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="px-1.5 py-0.5 rounded text-[10px] uppercase font-semibold"
                            style={{
                              backgroundColor: isAgent ? 'rgba(139, 92, 246, 0.18)' : 'rgba(16, 185, 129, 0.16)',
                              color: isAgent ? '#c4b5fd' : '#34d399'
                            }}
                          >
                            {isAgent ? 'AI Agent' : 'Human'}
                          </span>
                          <span className="text-xs font-semibold">{msg.authorName}</span>
                          {authorRole === 'owner' && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px] font-semibold border"
                              style={{ borderColor: '#f59e0b', color: '#fbbf24', backgroundColor: 'rgba(245, 158, 11, 0.14)' }}
                            >
                              👑 Owner
                            </span>
                          )}
                          {authorRole === 'admin' && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px] font-semibold border"
                              style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'rgba(99, 102, 241, 0.14)' }}
                            >
                              🛡️ Admin
                            </span>
                          )}
                          <span className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                            {new Date(msg.createdAt).toLocaleString()}
                          </span>
                          {msg.pinned && (
                            <span className="text-[10px] font-semibold" style={{ color: 'var(--accent)' }}>
                              Pinned
                            </span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1 opacity-80 group-hover:opacity-100 text-[11px]">
                          {QUICK_EMOJIS.map((em) => (
                            <button
                              key={em}
                              type="button"
                              onClick={() => void handleReact(msg, em)}
                              className="px-1.5 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                            >
                              {em}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => void handlePin(msg)}
                            className="px-1.5 py-0.5 rounded border cursor-pointer"
                            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                          >
                            {msg.pinned ? 'Unpin' : 'Pin'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void promoteMessage(msg, 'task')}
                            className="px-1.5 py-0.5 rounded border cursor-pointer"
                            style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                          >
                            → Task
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void promoteMessage(msg, 'page')}
                            className="px-1.5 py-0.5 rounded border cursor-pointer"
                            style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                          >
                            → Wiki
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void promoteMessage(msg, 'sidekick')}
                            className="px-1.5 py-0.5 rounded border cursor-pointer"
                            style={{ borderColor: '#8b5cf6', color: '#c4b5fd' }}
                          >
                            → Sidekick
                          </button>
                        </div>
                      </div>

                      <div className="text-sm whitespace-pre-wrap leading-relaxed">{msg.body}</div>

                      {reactionEntries.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {reactionEntries.map(([em, actors]) => (
                            <button
                              key={em}
                              type="button"
                              onClick={() => void handleReact(msg, em)}
                              className="px-1.5 py-0.5 rounded-full border text-[11px] cursor-pointer"
                              style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                            >
                              {em} {actors.length}
                            </button>
                          ))}
                        </div>
                      )}
                    </article>
                  )
                })
              )}
            </div>

            {/* Composer */}
            <form
              onSubmit={(e) => void handleSendMessage(e)}
              className="px-4 py-3 border-t space-y-2 shrink-0"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
            >
              {combinedRoster.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span style={{ color: 'var(--text-disabled)' }}>Mention:</span>
                  {combinedRoster.slice(0, 8).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setDraft((d) => `${d}${d.endsWith(' ') || !d ? '' : ' '}@${m.displayName} `)}
                      className="px-1.5 py-0.5 rounded border cursor-pointer"
                      style={{
                        borderColor: m.kind === 'agent' ? 'rgba(139, 92, 246, 0.45)' : 'var(--border)',
                        color: m.kind === 'agent' ? '#c4b5fd' : 'var(--text-secondary)'
                      }}
                    >
                      @{m.displayName}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={`Message #${activeGroup.name}…`}
                  className="flex-1 rounded-[8px] border px-3 py-2 text-sm"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <button
                  type="submit"
                  disabled={busy || !draft.trim()}
                  className="px-4 py-2 rounded-[8px] text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  Send
                </button>
              </div>
            </form>
          </>
        )}
      </section>

      {/* Right Column: Large-Group Roster (Humans + AI Agents) & Pinned Decisions */}
      {rightOpen && activeGroup && (
        <aside
          className="w-68 border-l flex flex-col shrink-0 overflow-hidden"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
            <h3 className="text-xs font-semibold uppercase tracking-wider">Members &amp; Pinned</h3>
            <input
              type="search"
              value={memberQuery}
              onChange={(e) => setMemberQuery(e.target.value)}
              placeholder="Search people & agents…"
              className="w-full rounded-[6px] border px-2 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
          </div>

          <div className="flex-1 overflow-y-auto p-3 space-y-4 text-xs">
            <div className="space-y-1.5">
              <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
                Humans ({humanRoster.length})
              </div>
              {humanRoster.map((m) => (
                <div key={m.id} className="flex items-center justify-between gap-2 px-2 py-1 rounded" style={{ backgroundColor: 'var(--surface-2)' }}>
                  <span className="truncate font-medium">{m.displayName}</span>
                  <span
                    className="text-[10px] font-semibold"
                    style={{
                      color: m.role === 'owner' ? '#fbbf24' : m.role === 'admin' ? 'var(--accent)' : 'var(--text-disabled)'
                    }}
                  >
                    {m.role === 'owner' ? '👑 Owner' : m.role === 'admin' ? '🛡️ Admin' : m.role ?? 'member'}
                  </span>
                </div>
              ))}
            </div>

            <div className="space-y-1.5">
              <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: '#c4b5fd' }}>
                AI Agents ({agentRoster.length})
              </div>
              {agentRoster.length === 0 ? (
                <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>No AI agents in this group yet.</div>
              ) : (
                agentRoster.map((m) => (
                  <div key={m.id} className="flex items-center justify-between gap-2 px-2 py-1 rounded border" style={{ backgroundColor: 'rgba(139, 92, 246, 0.10)', borderColor: 'rgba(139, 92, 246, 0.35)' }}>
                    <span className="truncate font-medium">{m.displayName}</span>
                    <span className="text-[10px]" style={{ color: '#c4b5fd' }}>AI</span>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-1.5 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
                Pinned Messages ({pinnedMessages.length})
              </div>
              {pinnedMessages.length === 0 ? (
                <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>Pin key decisions so everyone sees them here.</div>
              ) : (
                pinnedMessages.map((pm) => (
                  <div key={pm.id} className="rounded-[8px] border p-2 space-y-0.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
                    <div className="text-[10px] font-semibold">{pm.authorName}</div>
                    <div className="text-[11px] line-clamp-3" style={{ color: 'var(--text-secondary)' }}>{pm.body}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      )}

      {/* Create Group Modal */}
      {newGroupOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}
          onClick={() => setNewGroupOpen(false)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Create group"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleCreateGroup(e)}
            className="w-full max-w-md rounded-[12px] border p-4 space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-sm font-semibold">Create Group / Room</h2>
            <div className="flex gap-2 text-xs">
              <button
                type="button"
                onClick={() => setNewSource('workspace')}
                className="flex-1 py-1.5 rounded-[6px] border cursor-pointer"
                style={{
                  backgroundColor: newSource === 'workspace' ? 'var(--accent)' : 'var(--surface-2)',
                  borderColor: newSource === 'workspace' ? 'var(--accent)' : 'var(--border)',
                  color: newSource === 'workspace' ? '#fff' : 'var(--text-primary)'
                }}
              >
                Workspace Channel
              </button>
              <button
                type="button"
                disabled={!sidekickReachable}
                onClick={() => setNewSource('sidekick')}
                className="flex-1 py-1.5 rounded-[6px] border cursor-pointer disabled:opacity-40"
                style={{
                  backgroundColor: newSource === 'sidekick' ? '#7c3aed' : 'var(--surface-2)',
                  borderColor: newSource === 'sidekick' ? '#8b5cf6' : 'var(--border)',
                  color: newSource === 'sidekick' ? '#fff' : 'var(--text-primary)'
                }}
              >
                Sidekick E2EE Group {sidekickReachable ? '' : '(Offline)'}
              </button>
            </div>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Group name (e.g. architecture, release-team)…"
              className="w-full rounded-[6px] border px-3 py-1.5 text-sm"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <input
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Topic or description (optional)…"
              className="w-full rounded-[6px] border px-3 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewGroupOpen(false)}
                className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
