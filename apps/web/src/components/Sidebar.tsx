// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from 'react'
import type { ModuleRow, ProjectRow, WorkspaceRow } from '../api/types'
import { hasOpenDkgDragData, readOpenDkgDragData, type DragItemPayload } from '../lib/dnd'
import type { AppRoute } from '../lib/routes'
import { CollapsibleSection } from './CollapsibleSection'
import {
  BoardIcon,
  DocIcon,
  FilesIcon,
  GitBranchIcon,
  GraphIcon,
  HomeIcon,
  InboxIcon,
  LedgerIcon,
  NotebookIcon,
  NotesIcon,
  SettingsIcon,
  WhiteboardIcon
} from './Icons'

interface SidebarProps {
  collapsed: boolean
  simpleMode?: boolean
  isAdminOrOwner?: boolean
  workspaces: WorkspaceRow[]
  projects: ProjectRow[]
  modules: ModuleRow[]
  selectedWorkspaceId: string
  selectedProjectId: string
  selectedModuleId: string | null
  route: AppRoute
  inboxUnread: number
  sidekickChatOpen?: boolean
  onToggleSidekickChat?: () => void
  onSelectWorkspace: (workspaceId: string) => void
  onSelectProject: (projectId: string) => void
  onSelectModule: (moduleId: string | null) => void
  onNavigate: (route: AppRoute) => void
  onDropItemOnTab?: (targetTab: 'board' | 'page' | 'documents' | 'notes' | 'notebook', item: DragItemPayload) => void
}

const DROPPABLE_TABS = new Set(['board', 'page', 'documents', 'notes', 'notebook'])

export function Sidebar(props: SidebarProps) {
  const { collapsed } = props
  const [dragTargetTab, setDragTargetTab] = useState<string | null>(null)

  const navItems: {
    id: string
    label: string
    description: string
    active: boolean
    badge?: number
    icon: React.ReactNode
    onClick: () => void
  }[] = [
    {
      id: 'overview',
      label: 'Module home',
      description: 'Workspace overview: recent edits, open tasks, Sidekick intake, and active humans & AI agents.',
      active: props.route.view === 'overview' || props.route.view === 'module',
      icon: <HomeIcon size={15} />,
      onClick: () =>
        props.onNavigate(
          props.selectedModuleId
            ? { view: 'module', workspaceId: props.selectedWorkspaceId, moduleId: props.selectedModuleId }
            : { view: 'overview', workspaceId: props.selectedWorkspaceId }
        )
    },
    {
      id: 'page',
      label: 'Docs tree',
      description: 'Collaborative pages with block editor, inline annotations, proposals, and backlinks.',
      active: props.route.view === 'page',
      icon: <DocIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'page' })
    },
    {
      id: 'notes',
      label: 'Notes cards',
      description: 'Quick notes & incoming DKG Sidekick captures. Triage, tag, bulk-promote to Pages or Tasks.',
      active: props.route.view === 'notes',
      icon: <NotesIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'notes' })
    },
    {
      id: 'notebook',
      label: 'Notebook',
      description: 'Grounded AI research notebook: chat over workspace sources and generate briefings or mind maps.',
      active: props.route.view === 'notebook',
      icon: <NotebookIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'notebook' })
    },
    {
      id: 'whiteboard',
      label: 'Whiteboard',
      description: 'Miro-style infinite collaborative canvas for humans & AI agents with live CRDT sync and author tracking.',
      active: props.route.view === 'whiteboard',
      icon: <WhiteboardIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'whiteboard' })
    },
    {
      id: 'documents',
      label: 'Documents',
      description: 'Versioned files, PDFs, images, and CSVs with full-text/semantic search and promotion to Pages.',
      active: props.route.view === 'documents',
      icon: <FilesIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'documents' })
    },
    {
      id: 'board',
      label: 'Task board',
      description: 'Horizontal Kanban board with drag-and-drop, lease claiming, and Human/AI Agent delegation.',
      active: props.route.view === 'board',
      icon: <BoardIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'board' })
    },
    {
      id: 'inbox',
      label: 'Inbox',
      description: 'Handoffs and Human Curator approval gates from teammates, AI agents, and paused workflows.',
      active: props.route.view === 'inbox',
      badge: props.inboxUnread,
      icon: <InboxIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'inbox' })
    },
    {
      id: 'github',
      label: 'GitHub',
      description: 'Sync repositories, issues, and PRs, assign AI agents, and record architecture decisions.',
      active: props.route.view === 'github',
      icon: <GitBranchIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'github' })
    },
    {
      id: 'workflows',
      label: 'Workflows',
      description: 'Visual WM → Curator Gate → SWM / Verified Memory pipelines + 1-click export to n8n.',
      active: props.route.view === 'workflows',
      icon: <GraphIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'workflows' })
    },
    {
      id: 'graph',
      label: 'DKG Graph',
      description: 'Interactive knowledge graph, contributor analytics, live DKG sync telemetry, and WASM verification.',
      active: props.route.view === 'graph',
      icon: <GraphIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'graph' })
    },
    {
      id: 'ledger',
      label: 'Activity ledger',
      description: 'Tamper-evident audit timeline, Human vs Agent filters, hash-chain verification, and rollback.',
      active: props.route.view === 'ledger',
      icon: <LedgerIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'ledger' })
    },
    {
      id: 'finance_team',
      label: 'Team Finances',
      description: 'Private team Treasury, Budgets, Income & Expenses (Workspace Owners & Admins only).',
      active: props.route.view === 'finance' && props.route.section !== 'public',
      icon: <span className="text-[13px] leading-none">🔒</span>,
      onClick: () => props.onNavigate({ view: 'finance', section: 'team' })
    },
    {
      id: 'finance_public',
      label: 'Public Finances',
      description: 'Public Grants & Bounties board funded by the team — visible to all members & contributors.',
      active: props.route.view === 'finance' && props.route.section === 'public',
      icon: <span className="text-[13px] leading-none">🌍</span>,
      onClick: () => props.onNavigate({ view: 'finance', section: 'public' })
    },
    {
      id: 'settings',
      label: 'Settings',
      description: 'Cloud Relay & DKG transport, AI Harness auto-detection, Sidekick token, and workspace members.',
      active: props.route.view === 'settings',
      icon: <SettingsIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'settings' })
    }
  ]

  return (
    <aside
      aria-label="Workspace navigation"
      className="panel-transition border-r flex flex-col shrink-0 overflow-y-auto"
      style={{
        width: collapsed ? '60px' : '280px',
        backgroundColor: 'var(--surface-1)',
        borderColor: 'var(--border)'
      }}
    >
      {!collapsed && (!props.simpleMode || props.workspaces.length > 1) && (
        <div className="p-3.5 border-b space-y-2.5" style={{ borderColor: 'var(--border)' }}>
          <div>
            <label htmlFor="ws-select" className="block text-xs font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--text-disabled)' }}>
              Workspace
            </label>
            <select
              id="ws-select"
              value={props.selectedWorkspaceId}
              onChange={(e) => props.onSelectWorkspace(e.target.value)}
              className="w-full rounded-xl border px-3 py-2 text-sm"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              {props.workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </div>

          {!props.simpleMode && props.projects.length > 0 && (
            <div>
              <label htmlFor="project-select" className="block text-xs font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--text-disabled)' }}>
                Project
              </label>
              <select
                id="project-select"
                value={props.selectedProjectId}
                onChange={(e) => props.onSelectProject(e.target.value)}
                className="w-full rounded-xl border px-3 py-2 text-sm"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                {props.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      <nav className="p-2 space-y-2.5">
        {props.simpleMode ? (
          (() => {
            const simpleLabels: Record<string, { emoji: string; label: string }> = {
              overview: { emoji: '🏠', label: 'Home' },
              notes: { emoji: '📝', label: 'Notes' },
              board: { emoji: '✅', label: 'Tasks' },
              page: { emoji: '📄', label: 'Pages' },
              workflows: { emoji: '🤖', label: 'AI Helper' },
              whiteboard: { emoji: '🎨', label: 'Drawing Board' },
              documents: { emoji: '📂', label: 'Files & Plans' },
              notebook: { emoji: '📚', label: 'Study & Chat' },
              inbox: { emoji: '📬', label: 'Messages' },
              finance_team: { emoji: '🔒', label: 'Team Money' },
              finance_public: { emoji: '🌍', label: 'Public Grants' },
              graph: { emoji: '🗺️', label: 'Idea Map' },
              github: { emoji: '💻', label: 'Code & PRs' },
              ledger: { emoji: '🕒', label: 'History' },
              settings: { emoji: '⚙️', label: 'Settings' }
            }
            const mainIds = ['overview', 'notes', 'board', 'page', 'whiteboard', 'workflows']
            const moreIds = [
              'documents',
              'notebook',
              'inbox',
              ...(props.isAdminOrOwner === false ? ['finance_public'] : ['finance_team', 'finance_public']),
              'graph',
              'github',
              'ledger',
              'settings'
            ]
            const mainItems = mainIds
              .map((id) => navItems.find((item) => item.id === id))
              .filter((x): x is (typeof navItems)[number] => Boolean(x))
            const moreItems = moreIds
              .map((id) => navItems.find((item) => item.id === id))
              .filter((x): x is (typeof navItems)[number] => Boolean(x))
            const moreActive = moreItems.some((i) => i.active)

            const renderSimpleButton = (item: (typeof navItems)[number], big = false) => {
              const info = simpleLabels[item.id] ?? { emoji: '•', label: item.label }
              const isDroppable = Boolean(props.onDropItemOnTab) && DROPPABLE_TABS.has(item.id)
              const isOver = dragTargetTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onClick}
                  aria-label={item.label}
                  title={info.label}
                  aria-current={item.active ? 'page' : undefined}
                  onDragOver={
                    isDroppable
                      ? (ev) => {
                          if (hasOpenDkgDragData(ev)) {
                            ev.preventDefault()
                            ev.dataTransfer.dropEffect = 'copy'
                            setDragTargetTab(item.id)
                          }
                        }
                      : undefined
                  }
                  onDragLeave={isDroppable ? () => setDragTargetTab((cur) => (cur === item.id ? null : cur)) : undefined}
                  onDrop={
                    isDroppable
                      ? (ev) => {
                          ev.preventDefault()
                          setDragTargetTab(null)
                          const payload = readOpenDkgDragData(ev)
                          if (payload) {
                            props.onDropItemOnTab?.(
                              item.id as 'board' | 'page' | 'documents' | 'notes' | 'notebook',
                              payload
                            )
                          }
                        }
                      : undefined
                  }
                  className={`swarm-nav-btn ${item.active ? 'swarm-nav-active' : ''} w-full flex items-center justify-between gap-2.5 px-3 ${big ? 'py-2.5 text-[15px] font-medium' : 'py-2 text-sm'} rounded-xl cursor-pointer text-left transition-colors`}
                  style={{
                    backgroundColor: isOver
                      ? 'rgba(59, 130, 246, 0.2)'
                      : item.active
                        ? 'var(--surface-2)'
                        : 'transparent',
                    color: isOver || item.active ? 'var(--text-primary)' : 'var(--text-secondary)',
                    borderLeft: item.active ? '3px solid var(--accent)' : '3px solid transparent',
                    outline: isOver ? '1.5px dashed var(--accent)' : undefined
                  }}
                >
                  <span className="flex items-center gap-3 min-w-0">
                    <span className="shrink-0 text-lg leading-none">{info.emoji}</span>
                    {!collapsed && <span className="truncate">{isOver ? `Drop → ${info.label}` : info.label}</span>}
                  </span>
                  {!collapsed && item.badge !== undefined && item.badge > 0 && (
                    <span
                      className="px-2 py-0.5 rounded-full text-xs font-semibold"
                      style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              )
            }

            return (
              <>
                <div className="space-y-1">{mainItems.map((item) => renderSimpleButton(item, true))}</div>
                {!collapsed ? (
                  <div className="pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                    <CollapsibleSection title="More Tools" count={moreItems.length} defaultOpen={true}>
                      <div className="space-y-0.5 mt-1 opacity-85">{moreItems.map((item) => renderSimpleButton(item, false))}</div>
                    </CollapsibleSection>
                  </div>
                ) : (
                  <div className="pt-2 border-t space-y-0.5" style={{ borderColor: 'var(--border)' }}>
                    {moreItems.map((item) => renderSimpleButton(item, false))}
                  </div>
                )}
              </>
            )
          })()
        ) : (
          (
            [
              { title: 'Workspace', ids: ['overview', 'page', 'notes', 'board', 'whiteboard'] },
              { title: 'AI & Automation', ids: ['workflows', 'notebook', 'documents'] },
              {
                title: 'Knowledge & Team',
                ids: ['graph', 'inbox', 'github', 'ledger', 'settings']
              },
              {
                title: 'Finance',
                ids: props.isAdminOrOwner === false ? ['finance_public'] : ['finance_team', 'finance_public']
              }
            ] as const
          ).map((group) => {
            const groupItems = group.ids
              .map((id) => navItems.find((item) => item.id === id))
              .filter((x): x is (typeof navItems)[number] => Boolean(x))
            return (
              <div key={group.title} className="space-y-0.5">
                {!collapsed && (
                  <div
                    className="px-3 pb-1 text-xs uppercase tracking-wider font-semibold"
                    style={{ color: 'var(--text-disabled)' }}
                  >
                    {group.title}
                  </div>
                )}
                {groupItems.map((item) => {
                  const isDroppable = Boolean(props.onDropItemOnTab) && DROPPABLE_TABS.has(item.id)
                  const isOver = dragTargetTab === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={item.onClick}
                      aria-label={item.label}
                      title={
                        isDroppable
                          ? `${item.description} (Drop any Note, Group message, or Handoff here!)`
                          : collapsed
                            ? `${item.label} — ${item.description}`
                            : item.description
                      }
                      aria-current={item.active ? 'page' : undefined}
                      onDragOver={
                        isDroppable
                          ? (ev) => {
                              if (hasOpenDkgDragData(ev)) {
                                ev.preventDefault()
                                ev.dataTransfer.dropEffect = 'copy'
                                setDragTargetTab(item.id)
                              }
                            }
                          : undefined
                      }
                      onDragLeave={isDroppable ? () => setDragTargetTab((cur) => (cur === item.id ? null : cur)) : undefined}
                      onDrop={
                        isDroppable
                          ? (ev) => {
                              ev.preventDefault()
                              setDragTargetTab(null)
                              const payload = readOpenDkgDragData(ev)
                              if (payload) {
                                props.onDropItemOnTab?.(
                                  item.id as 'board' | 'page' | 'documents' | 'notes' | 'notebook',
                                  payload
                                )
                              }
                            }
                          : undefined
                      }
                      className={`swarm-nav-btn ${item.active ? 'swarm-nav-active' : ''} w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-[15px] cursor-pointer text-left transition-colors`}
                      style={{
                        backgroundColor: isOver
                          ? 'rgba(59, 130, 246, 0.2)'
                          : item.active
                            ? 'var(--surface-2)'
                            : 'transparent',
                        color: isOver || item.active ? 'var(--text-primary)' : 'var(--text-secondary)',
                        borderLeft: item.active ? '3px solid var(--accent)' : '3px solid transparent',
                        outline: isOver ? '1.5px dashed var(--accent)' : undefined
                      }}
                    >
                      <span className="flex items-center gap-3 min-w-0">
                        <span className="shrink-0">{item.icon}</span>
                        {!collapsed && <span className="truncate">{isOver ? `Drop → ${item.label}` : item.label}</span>}
                      </span>
                      {!collapsed && item.badge !== undefined && item.badge > 0 && (
                        <span
                          className="px-2 py-0.5 rounded-full text-xs font-semibold"
                          style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )
          })
        )}
      </nav>

      {!collapsed && !props.simpleMode && (
        <div className="p-2.5 border-t mt-2" style={{ borderColor: 'var(--border)' }}>
          <CollapsibleSection title="Modules" count={props.modules.length} defaultOpen={true}>
            {props.selectedModuleId && (
              <button
                type="button"
                onClick={() => props.onSelectModule(null)}
                className="mb-1 px-1.5 text-xs cursor-pointer underline"
                style={{ color: 'var(--accent)' }}
              >
                Show all modules
              </button>
            )}
            {props.modules.length === 0 ? (
              <p className="px-1.5 text-xs" style={{ color: 'var(--text-disabled)' }}>
                No modules yet.
              </p>
            ) : (
              <ul className="space-y-1">
                {props.modules.map((mod) => {
                  const active = props.selectedModuleId === mod.id
                  return (
                    <li key={mod.id}>
                      <button
                        type="button"
                        onClick={() => {
                          props.onSelectModule(mod.id)
                          props.onNavigate({
                            view: 'module',
                            workspaceId: props.selectedWorkspaceId,
                            moduleId: mod.id
                          })
                        }}
                        className="w-full text-left px-2 py-1 rounded-[6px] text-xs cursor-pointer truncate"
                        style={{
                          backgroundColor: active ? 'var(--surface-2)' : 'transparent',
                          color: active ? 'var(--accent)' : 'var(--text-secondary)'
                        }}
                      >
                        ▸ {mod.name}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </CollapsibleSection>
        </div>
      )}

      {/* Dedicated Bottom-Left Dock: Sidekick Chat & Full-Screen Groups */}
      <div
        className="mt-auto sticky bottom-0 p-3 border-t space-y-2"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        {!collapsed && (
          <div className="px-1 text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-disabled)' }}>
            {props.simpleMode ? 'Chat' : 'Live Communication'}
          </div>
        )}
        {props.onToggleSidekickChat && (
          <button
            type="button"
            onClick={props.onToggleSidekickChat}
            aria-label="Sidekick Chat"
            aria-pressed={props.sidekickChatOpen}
            title={props.simpleMode ? 'Chat with your AI & team assistant' : 'Sidekick Assistant Chat — bound to Wiki search, tasks, notes, whiteboard & DKG Sidekick'}
            className="w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl border text-[15px] font-medium cursor-pointer transition-colors"
            style={{
              backgroundColor: props.sidekickChatOpen ? 'var(--surface-2)' : 'transparent',
              borderColor: props.sidekickChatOpen ? 'rgba(139, 92, 246, 0.65)' : 'rgba(139, 92, 246, 0.36)',
              color: props.sidekickChatOpen ? 'var(--text-primary)' : 'var(--text-secondary)'
            }}
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <span
                aria-hidden="true"
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: props.sidekickChatOpen ? '#a78bfa' : 'rgba(167, 139, 250, 0.8)' }}
              />
              {!collapsed && <span className="truncate">{props.simpleMode ? '💬 Quick Chat' : 'Sidekick Chat'}</span>}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={() => props.onNavigate({ view: 'groups' })}
          aria-label="Groups"
          aria-current={props.route.view === 'groups' ? 'page' : undefined}
          title={props.simpleMode ? 'Talk with your team in group chat rooms' : 'Groups — Full-screen team & AI agent rooms synced with DKG Sidekick E2EE Groups'}
          className="w-full flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl border text-[15px] font-medium cursor-pointer transition-colors"
          style={{
            backgroundColor: props.route.view === 'groups' ? 'var(--surface-2)' : 'transparent',
            borderColor: props.route.view === 'groups' ? 'rgba(56, 189, 248, 0.65)' : 'rgba(56, 189, 248, 0.35)',
            color: props.route.view === 'groups' ? 'var(--text-primary)' : 'var(--text-secondary)'
          }}
        >
          <span className="flex items-center gap-2.5 min-w-0">
            <span
              aria-hidden="true"
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: props.route.view === 'groups' ? '#38bdf8' : 'rgba(56, 189, 248, 0.8)' }}
            />
            {!collapsed && <span className="truncate">{props.simpleMode ? '👥 Team Rooms' : 'Groups'}</span>}
          </span>
        </button>
      </div>
    </aside>
  )
}
