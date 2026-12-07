// SPDX-License-Identifier: GPL-3.0-or-later
import type { ModuleRow, ProjectRow, WorkspaceRow } from '../api/types'
import type { AppRoute } from '../lib/routes'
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
  workspaces: WorkspaceRow[]
  projects: ProjectRow[]
  modules: ModuleRow[]
  selectedWorkspaceId: string
  selectedProjectId: string
  selectedModuleId: string | null
  route: AppRoute
  inboxUnread: number
  onSelectWorkspace: (workspaceId: string) => void
  onSelectProject: (projectId: string) => void
  onSelectModule: (moduleId: string | null) => void
  onNavigate: (route: AppRoute) => void
}

export function Sidebar(props: SidebarProps) {
  const { collapsed } = props

  const navItems: {
    id: string
    label: string
    active: boolean
    badge?: number
    icon: React.ReactNode
    onClick: () => void
  }[] = [
    {
      id: 'overview',
      label: 'Module home',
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
      active: props.route.view === 'page',
      icon: <DocIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'page' })
    },
    {
      id: 'notes',
      label: 'Notes cards',
      active: props.route.view === 'notes',
      icon: <NotesIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'notes' })
    },
    {
      id: 'notebook',
      label: 'Notebook',
      active: props.route.view === 'notebook',
      icon: <NotebookIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'notebook' })
    },
    {
      id: 'whiteboard',
      label: 'Whiteboard',
      active: props.route.view === 'whiteboard',
      icon: <WhiteboardIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'whiteboard' })
    },
    {
      id: 'documents',
      label: 'Documents',
      active: props.route.view === 'documents',
      icon: <FilesIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'documents' })
    },
    {
      id: 'board',
      label: 'Task board',
      active: props.route.view === 'board',
      icon: <BoardIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'board' })
    },
    {
      id: 'inbox',
      label: 'Inbox',
      active: props.route.view === 'inbox',
      badge: props.inboxUnread,
      icon: <InboxIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'inbox' })
    },
    {
      id: 'github',
      label: 'GitHub',
      active: props.route.view === 'github',
      icon: <GitBranchIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'github' })
    },
    {
      id: 'workflows',
      label: 'Workflows',
      active: props.route.view === 'workflows',
      icon: <GraphIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'workflows' })
    },
    {
      id: 'graph',
      label: 'DKG Graph',
      active: props.route.view === 'graph',
      icon: <GraphIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'graph' })
    },
    {
      id: 'ledger',
      label: 'Activity ledger',
      active: props.route.view === 'ledger',
      icon: <LedgerIcon size={15} />,
      onClick: () => props.onNavigate({ view: 'ledger' })
    },
    {
      id: 'settings',
      label: 'Settings',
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
        width: collapsed ? '56px' : '260px',
        backgroundColor: 'var(--surface-1)',
        borderColor: 'var(--border)'
      }}
    >
      {!collapsed && (
        <div className="p-3 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
          <div>
            <label htmlFor="ws-select" className="block text-[11px] uppercase tracking-wider mb-1" style={{ color: 'var(--text-disabled)' }}>
              Workspace
            </label>
            <select
              id="ws-select"
              value={props.selectedWorkspaceId}
              onChange={(e) => props.onSelectWorkspace(e.target.value)}
              className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              {props.workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </div>

          {props.projects.length > 0 && (
            <div>
              <label htmlFor="project-select" className="block text-[11px] uppercase tracking-wider mb-1" style={{ color: 'var(--text-disabled)' }}>
                Project
              </label>
              <select
                id="project-select"
                value={props.selectedProjectId}
                onChange={(e) => props.onSelectProject(e.target.value)}
                className="w-full rounded-[6px] border px-2 py-1.5 text-xs"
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

      <nav className="p-2 space-y-1">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={item.onClick}
            title={collapsed ? item.label : undefined}
            aria-current={item.active ? 'page' : undefined}
            className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] text-sm cursor-pointer text-left"
            style={{
              backgroundColor: item.active ? 'var(--surface-2)' : 'transparent',
              color: item.active ? 'var(--text-primary)' : 'var(--text-secondary)',
              borderLeft: item.active ? '2px solid var(--accent)' : '2px solid transparent'
            }}
          >
            <span className="flex items-center gap-2.5 min-w-0">
              <span className="shrink-0">{item.icon}</span>
              {!collapsed && <span className="truncate">{item.label}</span>}
            </span>
            {!collapsed && item.badge !== undefined && item.badge > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-full text-[11px] font-medium"
                style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
              >
                {item.badge}
              </span>
            )}
          </button>
        ))}
      </nav>

      {!collapsed && (
        <div className="p-3 border-t mt-2" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[11px] uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
              Modules
            </span>
            {props.selectedModuleId && (
              <button
                type="button"
                onClick={() => props.onSelectModule(null)}
                className="text-[11px] cursor-pointer"
                style={{ color: 'var(--accent)' }}
              >
                All
              </button>
            )}
          </div>
          {props.modules.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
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
        </div>
      )}
    </aside>
  )
}
