// SPDX-License-Identifier: GPL-3.0-or-later
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { ApiClient, formatErrorSentence } from './api/client'
import type {
  MemberRow,
  ModuleRow,
  NodeEnvelope,
  NodeSyncTelemetry,
  ProjectRow,
  RadarEntry,
  SessionInfo,
  WorkspaceRow
} from './api/types'
import { connectWorkspaceStream, type StreamStatus } from './api/ws'
import { AuthGate } from './components/AuthGate'
import { CommandPalette } from './components/CommandPalette'
import { ContextDrawer, type DrawerTab } from './components/ContextDrawer'
import { GlobalContextMenu } from './components/GlobalContextMenu'
import { SidekickChatDrawer } from './components/SidekickChatDrawer'
import { Sidebar } from './components/Sidebar'
import { StagingTray } from './components/StagingTray'
import { Topbar } from './components/Topbar'
import { ViewErrorBoundary } from './components/ViewErrorBoundary'
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts'
import { slugifyKey, type DragItemPayload } from './lib/dnd'
import { parseRoute, routeToPath, type AppRoute } from './lib/routes'
import { shouldClearStoredToken } from './lib/auth-errors'
import { DocumentsView } from './views/DocumentsView'
import { DkgGraphView } from './views/DkgGraphView'
import { FinanceView } from './views/FinanceView'
import { GitHubView } from './views/GitHubView'
import { InboxView } from './views/InboxView'
import { LedgerView } from './views/LedgerView'
import { ModuleHomeView } from './views/ModuleHomeView'
import { NotebookView } from './views/NotebookView'
import { NotesGridView } from './views/NotesGridView'
import { SettingsView } from './views/SettingsView'
import { TaskBoardView } from './views/TaskBoardView'
import { WikiPageView } from './views/WikiPageView'

const WhiteboardView = lazy(() =>
  import('./views/WhiteboardView').then((mod) => ({ default: mod.WhiteboardView }))
)
const WorkflowsView = lazy(() =>
  import('./views/WorkflowsView').then((mod) => ({ default: mod.WorkflowsView }))
)
const GroupsView = lazy(() =>
  import('./views/GroupsView').then((mod) => ({ default: mod.GroupsView }))
)

const TOKEN_STORAGE_KEY = 'opendkg_token'
const THEME_STORAGE_KEY = 'opendkg_theme'
const UI_MODE_STORAGE_KEY = 'opendkg_simple_mode'

export function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_STORAGE_KEY))
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    return saved === 'light' ? 'light' : 'dark'
  })
  const [simpleMode, setSimpleMode] = useState<boolean>(() => {
    const saved = localStorage.getItem(UI_MODE_STORAGE_KEY)
    return saved === null ? true : saved === '1'
  })

  const [session, setSession] = useState<SessionInfo | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([])
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('')
  const [projects, setProjects] = useState<ProjectRow[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string>('')
  const [modules, setModules] = useState<ModuleRow[]>([])
  const [selectedModuleId, setSelectedModuleId] = useState<string | null>(null)

  const [nodes, setNodes] = useState<NodeEnvelope[]>([])
  const [inbox, setInbox] = useState<NodeEnvelope[]>([])
  const [members, setMembers] = useState<MemberRow[]>([])
  const [radar, setRadar] = useState<RadarEntry[]>([])

  const [route, setRoute] = useState<AppRoute>(() => parseRoute(window.location.pathname))
  const [navHistory, setNavHistory] = useState<AppRoute[]>(() => [parseRoute(window.location.pathname)])
  const [navIndex, setNavIndex] = useState(0)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [newPageOpen, setNewPageOpen] = useState(false)
  const [newPageTitle, setNewPageTitle] = useState('')
  const [newPageKey, setNewPageKey] = useState('')
  const [captureNoteNonce, setCaptureNoteNonce] = useState(0)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('chat')
  const [drawerNode, setDrawerNode] = useState<NodeEnvelope | null>(null)
  const [drawerTelemetry, setDrawerTelemetry] = useState<NodeSyncTelemetry | null>(null)
  const [sidekickChatOpen, setSidekickChatOpen] = useState(false)
  const [draftTrayOpen, setDraftTrayOpen] = useState(false)

  const [streamStatus, setStreamStatus] = useState<StreamStatus>('disconnected')
  const [streamGapNotice, setStreamGapNotice] = useState<string | null>(null)
  const [dropToast, setDropToast] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [startupError, setStartupError] = useState<string | null>(null)
  const [bootstrapBusy, setBootstrapBusy] = useState(false)

  const api = useMemo(() => (token ? new ApiClient(token) : null), [token])

  useEffect(() => {
    document.documentElement.setAttribute('data-ui-mode', simpleMode ? 'simple' : 'advanced')
  }, [simpleMode])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  }, [theme])

  useEffect(() => {
    const onPopState = () => setRoute(parseRoute(window.location.pathname))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = useCallback((next: AppRoute) => {
    const path = routeToPath(next)
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path)
    }
    setRoute(next)
    setNavHistory((prev) => {
      const sliced = prev.slice(0, navIndex + 1)
      const last = sliced[sliced.length - 1]
      if (last && routeToPath(last) === path) return prev
      return [...sliced.slice(-49), next]
    })
    setNavIndex((idx) => Math.min(idx + 1, 49))
  }, [navIndex])

  const canGoBack = navIndex > 0
  const canGoForward = navIndex < navHistory.length - 1

  const goBack = useCallback(() => {
    if (navIndex <= 0) return
    const nextIdx = navIndex - 1
    const target = navHistory[nextIdx]
    if (!target) return
    const path = routeToPath(target)
    if (window.location.pathname !== path) window.history.pushState({}, '', path)
    setNavIndex(nextIdx)
    setRoute(target)
  }, [navHistory, navIndex])

  const goForward = useCallback(() => {
    if (navIndex >= navHistory.length - 1) return
    const nextIdx = navIndex + 1
    const target = navHistory[nextIdx]
    if (!target) return
    const path = routeToPath(target)
    if (window.location.pathname !== path) window.history.pushState({}, '', path)
    setNavIndex(nextIdx)
    setRoute(target)
  }, [navHistory, navIndex])

  const loadWorkspaceData = useCallback(
    async (client: ApiClient, wsId: string) => {
      setWorkspaceLoading(true)
      try {
        const [projRes, nodesRes, inboxRes, membersRes, radarRes] = await Promise.all([
          client.listProjects(wsId),
          client.listNodes(wsId, { limit: 200 }),
          client.listInbox(wsId),
          client.listMembers(wsId),
          client.getRadar(wsId)
        ])
        setProjects(projRes.items)
        const firstProjId = projRes.items[0]?.id ?? ''
        setSelectedProjectId((prev) =>
          projRes.items.some((p) => p.id === prev) ? prev : firstProjId
        )
        setNodes(nodesRes.items)
        setInbox(inboxRes.items)
        setMembers(membersRes.items)
        setRadar(radarRes.items)
        setLoadError(null)
      } catch (err) {
        setLoadError(formatErrorSentence(err))
      } finally {
        setWorkspaceLoading(false)
      }
    },
    []
  )

  const bootstrapSession = useCallback(
    async (bearer: string) => {
      setStartupError(null)
      const client = new ApiClient(bearer)
      const [sess, wsRes] = await Promise.all([client.session(), client.listWorkspaces()])
      setSession(sess)
      setWorkspaces(wsRes.items)
      localStorage.setItem(TOKEN_STORAGE_KEY, bearer)
      setToken(bearer)

      const initialWsId =
        (route.view === 'overview' || route.view === 'module') && route.workspaceId
          ? route.workspaceId
          : wsRes.items[0]?.id ?? ''

      if (initialWsId) {
        setSelectedWorkspaceId(initialWsId)
        setSidebarCollapsed(localStorage.getItem(`opendkg_sidebar_${initialWsId}`) === '1')
        if (route.view === 'module') setSelectedModuleId(route.moduleId)
        await loadWorkspaceData(client, initialWsId)
      }
    },
    [loadWorkspaceData, route]
  )

  const handleBootstrapError = useCallback((err: unknown) => {
    if (shouldClearStoredToken(err)) {
      localStorage.removeItem(TOKEN_STORAGE_KEY)
      setToken(null)
      setSession(null)
      setStartupError(null)
      return
    }
    // Keep the saved token on transient network and 5xx failures.
    setStartupError(formatErrorSentence(err))
  }, [])

  useEffect(() => {
    if (!token) return
    void bootstrapSession(token).catch(handleBootstrapError)
    // The stored token is bootstrapped once; Retry uses retryBootstrap explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!api || !selectedProjectId) {
      setModules([])
      return
    }
    let cancelled = false
    void api
      .listModules(selectedProjectId)
      .then((res) => {
        if (!cancelled) setModules(res.items)
      })
      .catch((err) => {
        if (!cancelled) {
          setModules([])
          setLoadError(formatErrorSentence(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [api, selectedProjectId])

  useEffect(() => {
    if (!token || !selectedWorkspaceId || !api) return
    return connectWorkspaceStream({
      workspaceId: selectedWorkspaceId,
      token,
      onStatus: setStreamStatus,
      onGap: () => setStreamGapNotice('Missed events gap detected; refreshed workspace'),
      onEvent: () => {
        void loadWorkspaceData(api, selectedWorkspaceId)
      }
    })
  }, [token, selectedWorkspaceId, api, loadWorkspaceData])

  // Low-quota live presence heartbeat (once every 3 min, ONLY when tab is visible -> 0 req when backgrounded)
  const refreshPresence = useCallback(async () => {
    if (!api || !selectedWorkspaceId || typeof api.pingPresence !== 'function') return
    try {
      const res = await api.pingPresence(selectedWorkspaceId)
      if (Array.isArray(res.items)) setMembers(res.items)
    } catch {
      // ignore transient network errors
    }
  }, [api, selectedWorkspaceId])

  useEffect(() => {
    if (!token || !selectedWorkspaceId || !api) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshPresence()
      }
    }, 180_000)
    return () => window.clearInterval(timer)
  }, [token, selectedWorkspaceId, api, refreshPresence])

  const openNode = useCallback(
    (node: NodeEnvelope) => {
      if (node.type === 'page' || node.type === 'decision') {
        navigate({ view: 'page', nodeKey: node.key })
        return
      }
      if (node.type === 'note') {
        navigate({ view: 'notes' })
        setDrawerNode(node)
        setDrawerTab('provenance')
        setDrawerOpen(true)
        return
      }
      if (node.type === 'task') {
        navigate({ view: 'board' })
        setDrawerNode(node)
        setDrawerTab('chat')
        setDrawerOpen(true)
        return
      }
      if (node.type === 'handoff') {
        navigate({ view: 'inbox' })
        setDrawerNode(node)
        setDrawerTab('chat')
        setDrawerOpen(true)
        return
      }
      if (node.type === 'whiteboard') {
        navigate({
          view: 'whiteboard',
          whiteboardId: typeof node.meta.whiteboardId === 'string' ? node.meta.whiteboardId : undefined
        })
        return
      }
      setDrawerNode(node)
      setDrawerTab('chat')
      setDrawerOpen(true)
    },
    [navigate]
  )

  const openDrawer = useCallback((node: NodeEnvelope, tab: DrawerTab, telemetry?: NodeSyncTelemetry) => {
    setDrawerNode(node)
    setDrawerTab(tab)
    setDrawerTelemetry(telemetry ?? null)
    setDrawerOpen(true)
  }, [])

  const handleDropItemOnSidebarTab = useCallback(
    async (targetTab: 'board' | 'page' | 'documents' | 'notes' | 'notebook', item: DragItemPayload) => {
      if (!api || !selectedWorkspaceId || !selectedProjectId) return
      try {
        if (targetTab === 'board') {
          await api.createTask({
            workspaceId: selectedWorkspaceId,
            projectId: selectedProjectId,
            moduleId: selectedModuleId,
            title: item.title.slice(0, 120),
            acceptanceCriteria: [`Created via drag-and-drop from ${item.sourceKind}`]
          })
          setDropToast(`Converted "${item.title.slice(0, 40)}" → Task on Task Board!`)
        } else if (targetTab === 'page') {
          const key = `wiki/${slugifyKey(item.title, 'page')}`
          await api.createNode({
            type: 'page',
            workspaceId: selectedWorkspaceId,
            projectId: selectedProjectId,
            moduleId: selectedModuleId,
            key,
            title: item.title,
            body: item.body || `# ${item.title}\n`,
            status: 'draft'
          })
          setDropToast(`Created Wiki Page "${item.title.slice(0, 40)}"!`)
        } else if (targetTab === 'documents') {
          const docCategory =
            item.docCategory ?? (item.sourceKind === 'handoff' ? 'handoffs' : 'plans')
          await api.createNode({
            type: 'page',
            workspaceId: selectedWorkspaceId,
            projectId: selectedProjectId,
            moduleId: selectedModuleId,
            key: `${docCategory}/${slugifyKey(item.title, docCategory)}`,
            title: item.title,
            body: item.body || item.title,
            status: 'draft',
            meta: { docCategory, sourceKind: item.sourceKind }
          })
          setDropToast(`Saved "${item.title.slice(0, 40)}" → Documents (${docCategory})!`)
        } else if (targetTab === 'notes') {
          await api.createNode({
            type: 'note',
            workspaceId: selectedWorkspaceId,
            projectId: selectedProjectId,
            moduleId: selectedModuleId,
            key: `note/${slugifyKey(item.title, 'note')}`,
            title: item.title,
            body: item.body || item.title,
            status: 'active',
            meta: { tags: item.tags ?? ['from-drop'] }
          })
          setDropToast(`Saved "${item.title.slice(0, 40)}" → Notes!`)
        } else if (targetTab === 'notebook') {
          const nb = await api.createNotebook({
            workspaceId: selectedWorkspaceId,
            projectId: selectedProjectId,
            moduleId: selectedModuleId,
            title: item.title,
            editorDraft: item.body || item.title
          })
          setDropToast(`Opened "${item.title.slice(0, 40)}" in Notebook!`)
          navigate({ view: 'notebook', notebookId: nb.id })
        }
        await loadWorkspaceData(api, selectedWorkspaceId)
        window.setTimeout(() => setDropToast(null), 3200)
      } catch (err) {
        setLoadError(formatErrorSentence(err))
      }
    },
    [api, selectedWorkspaceId, selectedProjectId, selectedModuleId, loadWorkspaceData, navigate]
  )

  const shortcutHandlers = useMemo(
    () => ({
      onCommandPalette: () => setPaletteOpen((v) => !v),
      onGoModule: () =>
        navigate(
          selectedModuleId
            ? { view: 'module', workspaceId: selectedWorkspaceId, moduleId: selectedModuleId }
            : { view: 'overview', workspaceId: selectedWorkspaceId }
        ),
      onGoInbox: () => navigate({ view: 'inbox' }),
      onGoLedger: () => navigate({ view: 'ledger' }),
      onCaptureNote: () => {
        navigate({ view: 'notes' })
        setCaptureNoteNonce((n) => n + 1)
      },
      onNewPage: () => setNewPageOpen(true),
      onHistoryBack: () => window.history.back(),
      onHistoryForward: () => window.history.forward(),
      onToggleHelp: () => setShortcutsOpen((v) => !v)
    }),
    [navigate, selectedModuleId, selectedWorkspaceId]
  )

  useKeyboardShortcuts(shortcutHandlers)

  const retryBootstrap = async () => {
    if (!token || bootstrapBusy) return
    setBootstrapBusy(true)
    setStartupError(null)
    try {
      await bootstrapSession(token)
    } catch (err) {
      handleBootstrapError(err)
    } finally {
      setBootstrapBusy(false)
    }
  }

  if (startupError && token) {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-6"
        style={{ backgroundColor: 'var(--bg)', color: 'var(--text-primary)' }}
      >
        <div
          className="w-full max-w-md rounded-[14px] border p-6"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--accent)' }}>
            OpenDKG Workspace
          </div>
          <h1 className="text-xl font-semibold mt-1">Workspace connection failed</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
            Your saved token is kept. Nothing changed; retry when the API is reachable.
          </p>
          <div
            role="alert"
            className="mt-4 rounded-[6px] border px-3 py-2 text-xs"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
          >
            {startupError}
          </div>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={() => void retryBootstrap()}
              disabled={bootstrapBusy}
              className="px-3.5 py-2 rounded-[6px] text-sm font-medium text-white cursor-pointer disabled:opacity-60"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {bootstrapBusy ? 'Retrying…' : 'Retry'}
            </button>
            <button
              type="button"
              onClick={() => {
                localStorage.removeItem(TOKEN_STORAGE_KEY)
                setToken(null)
                setSession(null)
                setStartupError(null)
              }}
              className="px-3.5 py-2 rounded-[6px] text-sm border cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!token || !session || !api) {
    return <AuthGate onAuthenticate={bootstrapSession} />
  }

  const currentWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId)
  const currentProject = projects.find((p) => p.id === selectedProjectId)
  const currentModule = modules.find((m) => m.id === selectedModuleId) ?? null

  const pages = nodes.filter((n) => n.type === 'page' || n.type === 'decision')
  const notes = nodes.filter((n) => n.type === 'note')
  const tasks = nodes.filter((n) => n.type === 'task')
  const sources = [...pages, ...notes]

  const refreshWorkspace = async () => {
    if (selectedWorkspaceId) {
      await loadWorkspaceData(api, selectedWorkspaceId)
    }
  }

  const createNewPage = async (event: FormEvent) => {
    event.preventDefault()
    if (!selectedWorkspaceId || !selectedProjectId || !newPageKey.trim()) return
    try {
      const created = await api.createNode({
        type: 'page',
        workspaceId: selectedWorkspaceId,
        projectId: selectedProjectId,
        moduleId: selectedModuleId,
        key: newPageKey.trim(),
        title: newPageTitle.trim() || newPageKey.trim(),
        body: `# ${newPageTitle.trim() || newPageKey.trim()}\n\n`,
        status: 'draft'
      })
      setNewPageOpen(false)
      setNewPageTitle('')
      setNewPageKey('')
      await refreshWorkspace()
      navigate({ view: 'page', nodeKey: created.key })
    } catch (err) {
      setLoadError(formatErrorSentence(err))
    }
  }

  const moduleHomeShowsError =
    (route.view === 'overview' || route.view === 'module') &&
    !workspaceLoading &&
    Boolean(loadError) &&
    (currentModule ? nodes.filter((n) => n.moduleId === currentModule.id).length === 0 : nodes.length === 0) &&
    inbox.length === 0

  return (
    <div className="h-screen flex flex-col overflow-hidden" style={{ backgroundColor: 'var(--bg)', color: 'var(--text-primary)' }}>
      <Topbar
        workspaceName={currentWorkspace?.name ?? 'Workspace'}
        workspaceVisibility={currentWorkspace?.visibility ?? 'private'}
        projectName={currentProject?.name ?? ''}
        moduleName={currentModule?.name ?? null}
        principalName={session.principal.displayName}
        principalKind={session.principal.kind}
        theme={theme}
        simpleMode={simpleMode}
        onToggleSimpleMode={() => {
          setSimpleMode((prev) => {
            const next = !prev
            localStorage.setItem(UI_MODE_STORAGE_KEY, next ? '1' : '0')
            return next
          })
        }}
        draftCount={nodes.filter((n) => n.deletedAt === null && n.meta?.stagedDraft === true && n.status !== 'archived').length}
        draftTrayOpen={draftTrayOpen}
        onToggleDraftTray={() => setDraftTrayOpen((v) => !v)}
        onDropIntoDraftTray={(item) => {
          if (!api || !selectedWorkspaceId || !selectedProjectId) return
          void api
            .createNode({
              type: 'note',
              workspaceId: selectedWorkspaceId,
              projectId: selectedProjectId,
              moduleId: selectedModuleId,
              key: `staging/${slugifyKey(item.title, 'draft')}`,
              title: item.title.slice(0, 100),
              body: item.body || item.title,
              status: 'active',
              meta: { stagedDraft: true, sourceKind: item.sourceKind, tags: item.tags ?? ['staging-draft'] }
            })
            .then(async () => {
              await refreshWorkspace()
              setDraftTrayOpen(true)
              setDropToast(`Staged "${item.title.slice(0, 36)}" in Draft Tray!`)
              window.setTimeout(() => setDropToast(null), 3000)
            })
        }}
        streamStatus={streamStatus}
        streamGapNotice={streamGapNotice}
        activeCollaborators={members.map((m) => ({
          id: m.principalId,
          name: m.displayName,
          kind: m.kind,
          role: m.role,
          active: m.principalId === session.principal.id || Boolean(m.online),
          lastSeenAt: m.lastSeenAt ?? null
        }))}
        onRefreshPresence={() => void refreshPresence()}
        activeToken={token ?? ''}
        canInvite={
          session.memberships.some(
            (m) =>
              m.workspaceId === selectedWorkspaceId &&
              (String(m.role) === 'owner' || String(m.role) === 'admin')
          ) ||
          members.some(
            (m) =>
              m.principalId === session.principal.id &&
              (String(m.role) === 'owner' || String(m.role) === 'admin')
          )
        }
        onCreateInvite={async (role, label) => {
          const res = await api.createInvitation(selectedWorkspaceId, { role, label })
          return res.token
        }}
        onCreateAgent={async (displayName) => {
          const res = await api.registerAgent({
            workspaceId: selectedWorkspaceId,
            displayName,
            role: 'member'
          })
          void refreshPresence()
          return { id: res.agent.id, displayName: res.agent.displayName, token: res.token }
        }}
        onToggleSidebar={() => {
          setSidebarCollapsed((prev) => {
            const next = !prev
            if (selectedWorkspaceId) {
              localStorage.setItem(`opendkg_sidebar_${selectedWorkspaceId}`, next ? '1' : '0')
            }
            return next
          })
        }}
        onOpenPalette={() => setPaletteOpen(true)}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onGoBack={goBack}
        onGoForward={goForward}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        onToggleShortcuts={() => setShortcutsOpen((prev) => !prev)}
        onSignOut={() => {
          localStorage.removeItem(TOKEN_STORAGE_KEY)
          setToken(null)
          setSession(null)
        }}
      />

      <div className="flex-1 flex min-h-0 overflow-hidden">
        <Sidebar
          collapsed={sidebarCollapsed}
          simpleMode={simpleMode}
          isAdminOrOwner={
            session.memberships.some(
              (m) =>
                m.workspaceId === selectedWorkspaceId &&
                (String(m.role) === 'admin' || String(m.role) === 'owner')
            ) && session.principal.kind === 'human'
          }
          workspaces={workspaces}
          projects={projects}
          modules={modules}
          selectedWorkspaceId={selectedWorkspaceId}
          selectedProjectId={selectedProjectId}
          selectedModuleId={selectedModuleId}
          route={route}
          inboxUnread={inbox.length}
          sidekickChatOpen={sidekickChatOpen}
          onToggleSidekickChat={() => setSidekickChatOpen((prev) => !prev)}
          onSelectWorkspace={(wsId) => {
            setSelectedWorkspaceId(wsId)
            setSelectedModuleId(null)
            setSidebarCollapsed(localStorage.getItem(`opendkg_sidebar_${wsId}`) === '1')
            void loadWorkspaceData(api, wsId)
            navigate({ view: 'overview', workspaceId: wsId })
          }}
          onSelectProject={(projId) => {
            setSelectedProjectId(projId)
            setSelectedModuleId(null)
          }}
          onSelectModule={setSelectedModuleId}
          onNavigate={navigate}
          onDropItemOnTab={(tab, item) => void handleDropItemOnSidebarTab(tab, item)}
        />

        <main className="flex-1 overflow-y-auto min-w-0">
          <ViewErrorBoundary resetKey={`${route.view}:${selectedWorkspaceId}`}>
          {loadError && !moduleHomeShowsError && (
            <div
              role="alert"
              className="m-4 rounded-[6px] border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
            >
              {loadError}
            </div>
          )}

          {(route.view === 'overview' || route.view === 'module') && (
            <ModuleHomeView
              simpleMode={simpleMode}
              workspaceId={selectedWorkspaceId}
              hasProject={Boolean(selectedProjectId)}
              selectedModule={currentModule}
              nodes={nodes}
              inbox={inbox}
              radar={radar}
              members={members}
              loading={workspaceLoading}
              error={loadError}
              onRetry={() => void refreshWorkspace()}
              onOpenNode={openNode}
              onNavigate={navigate}
              onNewPage={() => setNewPageOpen(true)}
            />
          )}

          {route.view === 'page' && (
            <WikiPageView
              simpleMode={simpleMode}
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              principalKind={session.principal.kind}
              selectedNodeKey={route.nodeKey}
              pages={pages}
              allNodes={nodes}
              onSelectNodeKey={(key) => navigate({ view: 'page', nodeKey: key })}
              onOpenNode={openNode}
              onOpenDrawer={openDrawer}
              onExploreGraph={(nodeId) => navigate({ view: 'graph', rootNodeId: nodeId, depth: 2 })}
              onNodeChanged={refreshWorkspace}
              onNewPage={() => setNewPageOpen(true)}
            />
          )}

          {route.view === 'notes' && (
            <NotesGridView
              simpleMode={simpleMode}
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              captureRequested={captureNoteNonce}
              onOpenDrawer={openDrawer}
              onNotesChanged={refreshWorkspace}
            />
          )}

          {route.view === 'notebook' && (
            <NotebookView
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              notebookId={route.notebookId}
              sources={sources}
              notes={notes}
              onOpenNode={openNode}
              onExploreGraph={(notebookId) => navigate({ view: 'graph', rootNodeId: notebookId, depth: 2 })}
              onCreatedNote={refreshWorkspace}
            />
          )}

          {route.view === 'whiteboard' && (
            <Suspense
              fallback={
                <div className="p-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
                  Loading whiteboard…
                </div>
              }
            >
              <WhiteboardView
                api={api}
                workspaceId={selectedWorkspaceId}
                projectId={selectedProjectId}
                moduleId={selectedModuleId}
                whiteboardId={route.whiteboardId}
                token={token}
                principalId={session.principal.id}
                principalName={session.principal.displayName}
                principalKind={session.principal.kind}
                nodes={nodes}
                onOpenDrawer={openDrawer}
                onNodesChanged={refreshWorkspace}
              />
            </Suspense>
          )}

          {route.view === 'workflows' && (
            <Suspense
              fallback={
                <div className="p-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
                  Loading workflows…
                </div>
              }
            >
              <WorkflowsView
                simpleMode={simpleMode}
                api={api}
                workspaceId={selectedWorkspaceId}
                projectId={selectedProjectId}
                moduleId={selectedModuleId}
                principalKind={session.principal.kind}
                workspaceNodes={nodes}
                members={members}
                onOpenNode={openNode}
                onNavigate={navigate}
                onWorkspaceChanged={refreshWorkspace}
              />
            </Suspense>
          )}

          {route.view === 'groups' && (
            <Suspense
              fallback={
                <div className="p-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
                  Loading groups…
                </div>
              }
            >
              <GroupsView
                api={api}
                workspaceId={selectedWorkspaceId}
                projectId={selectedProjectId}
                moduleId={selectedModuleId}
                members={members}
                onWorkspaceChanged={refreshWorkspace}
              />
            </Suspense>
          )}

          {route.view === 'documents' && (
            <DocumentsView
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              modules={modules}
              principalKind={session.principal.kind}
              documentId={route.documentId}
              onSelectDocument={(documentId) => navigate({ view: 'documents', documentId })}
              onOpenNode={openNode}
              onPromoted={refreshWorkspace}
            />
          )}

          {route.view === 'board' && (
            <TaskBoardView
              simpleMode={simpleMode}
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              principalId={session.principal.id}
              tasks={tasks}
              members={members}
              onOpenDrawer={openDrawer}
              onTasksChanged={refreshWorkspace}
            />
          )}

          {route.view === 'inbox' && (
            <InboxView
              api={api}
              simpleMode={simpleMode}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              members={members}
              handoffs={inbox}
              onOpenDrawer={openDrawer}
              onChanged={refreshWorkspace}
            />
          )}

          {route.view === 'github' && (
            <GitHubView
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              nodes={nodes}
              onLinked={refreshWorkspace}
            />
          )}

          {route.view === 'graph' && (
            <DkgGraphView
              api={api}
              simpleMode={simpleMode}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              moduleId={selectedModuleId}
              token={token}
              principalKind={session.principal.kind}
              initialRootNodeId={route.rootNodeId ?? null}
              initialDepth={route.depth}
              nodes={nodes}
              members={members}
              modules={modules}
              onOpenNode={openNode}
              onOpenDrawer={openDrawer}
              onChanged={refreshWorkspace}
            />
          )}

          {route.view === 'ledger' && (
            <LedgerView
              api={api}
              simpleMode={simpleMode}
              workspaceId={selectedWorkspaceId}
              members={members}
              modules={modules}
              onRolledBack={refreshWorkspace}
            />
          )}

          {route.view === 'finance' && (
            <FinanceView
              api={api}
              workspaceId={selectedWorkspaceId}
              projectId={selectedProjectId}
              initialTab={route.section === 'public' ? 'public' : 'treasury'}
              onChanged={refreshWorkspace}
            />
          )}

          {route.view === 'settings' && (
            <SettingsView
              api={api}
              activeToken={token ?? ''}
              currentDisplayName={session.principal.displayName}
              currentRole={
                members.find((m) => m.principalId === session.principal.id)?.role ??
                session.memberships.find((m) => m.workspaceId === selectedWorkspaceId)?.role
              }
              workspaceId={selectedWorkspaceId}
              currentWorkspace={currentWorkspace ?? null}
              workspaces={workspaces}
              onSwitchWorkspace={(wsId) => {
                setSelectedWorkspaceId(wsId)
                setSelectedModuleId(null)
                void loadWorkspaceData(api, wsId)
                navigate({ view: 'overview', workspaceId: wsId })
              }}
              onWorkspacesChanged={async (selectWsId) => {
                const wsRes = await api.listWorkspaces()
                setWorkspaces(wsRes.items)
                if (selectWsId) {
                  setSelectedWorkspaceId(selectWsId)
                  setSelectedModuleId(null)
                  await loadWorkspaceData(api, selectWsId)
                }
              }}
              projectId={selectedProjectId}
              members={members}
              projects={projects}
              modules={modules}
              onProfileUpdated={(newDisplayName) => {
                setSession((prev) =>
                  prev ? { ...prev, principal: { ...prev.principal, displayName: newDisplayName } } : prev
                )
              }}
              onUpdated={refreshWorkspace}
            />
          )}
          </ViewErrorBoundary>
        </main>

        <SidekickChatDrawer
          open={sidekickChatOpen}
          api={api}
          workspaceId={selectedWorkspaceId}
          projectId={selectedProjectId}
          moduleId={selectedModuleId}
          onClose={() => setSidekickChatOpen(false)}
          onWorkspaceChanged={refreshWorkspace}
        />

        <ContextDrawer
          open={drawerOpen}
          tab={drawerTab}
          node={drawerNode}
          api={api}
          allNodes={nodes}
          principalKind={session.principal.kind}
          telemetry={drawerTelemetry}
          members={members}
          onSelectTab={setDrawerTab}
          onClose={() => setDrawerOpen(false)}
          onNodeUpdated={(updated) => {
            setDrawerNode(updated)
            void refreshWorkspace()
          }}
          onOpenNode={openNode}
          onExploreSubgraph={(nodeId) => navigate({ view: 'graph', rootNodeId: nodeId, depth: 2 })}
        />
      </div>

      <CommandPalette
        open={paletteOpen}
        api={api}
        workspaceId={selectedWorkspaceId}
        moduleId={selectedModuleId}
        onClose={() => setPaletteOpen(false)}
        onNavigate={navigate}
        onOpenNode={openNode}
        onTriggerNewPage={() => setNewPageOpen(true)}
        onTriggerNewNote={() => {
          navigate({ view: 'notes' })
          setCaptureNoteNonce((n) => n + 1)
        }}
      />

      <GlobalContextMenu
        api={api}
        workspaceId={selectedWorkspaceId}
        projectId={selectedProjectId}
        moduleId={selectedModuleId}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenSidekickChat={() => setSidekickChatOpen((v) => !v)}
        onNewPage={() => setNewPageOpen(true)}
        onWorkspaceChanged={refreshWorkspace}
      />

      <StagingTray
        api={api}
        workspaceId={selectedWorkspaceId}
        projectId={selectedProjectId}
        moduleId={selectedModuleId}
        nodes={nodes}
        open={draftTrayOpen}
        onOpenChange={setDraftTrayOpen}
        onNavigate={navigate}
        onWorkspaceChanged={refreshWorkspace}
      />

      {dropToast && (
        <div
          role="status"
          className="fixed bottom-16 right-4 z-50 rounded-[8px] border px-3.5 py-2 text-xs font-medium shadow-xl"
          style={{
            backgroundColor: 'var(--surface-1)',
            borderColor: 'var(--success)',
            color: 'var(--success)'
          }}
        >
          ✓ {dropToast}
        </div>
      )}

      {newPageOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={() => setNewPageOpen(false)}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Create new page"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void createNewPage(e)}
            className="w-full max-w-lg rounded-2xl border p-6 space-y-4 shadow-2xl"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-xl font-bold tracking-tight">New page</h2>
            <div>
              <label className="block text-sm font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                Title
              </label>
              <input
                type="text"
                value={newPageTitle}
                onChange={(e) => setNewPageTitle(e.target.value)}
                placeholder="Getting started"
                className="w-full rounded-xl border px-3.5 py-2.5 text-base"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                Slug key (slash path)
              </label>
              <input
                type="text"
                required
                value={newPageKey}
                onChange={(e) => setNewPageKey(e.target.value)}
                placeholder="guide/getting-started"
                className="w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setNewPageOpen(false)}
                className="px-4 py-2 rounded-xl border text-sm font-medium cursor-pointer"
                style={{ borderColor: 'var(--border)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-xl text-sm font-semibold text-white cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                Create page
              </button>
            </div>
          </form>
        </div>
      )}

      {shortcutsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}
          onClick={() => setShortcutsOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border p-6 space-y-4 text-sm shadow-2xl"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-lg font-bold tracking-tight">Keyboard shortcuts</h2>
            <ul className="space-y-2.5">
              <li className="flex justify-between"><span>Command palette</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>⌘ / Ctrl + K</kbd></li>
              <li className="flex justify-between"><span>Module home</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>G then M</kbd></li>
              <li className="flex justify-between"><span>Handoff Inbox</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>G then I</kbd></li>
              <li className="flex justify-between"><span>Activity Ledger</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>G then L</kbd></li>
              <li className="flex justify-between"><span>Capture note</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>C</kbd></li>
              <li className="flex justify-between"><span>New page</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>N</kbd></li>
              <li className="flex justify-between"><span>Back / Forward</span><kbd className="font-mono text-xs px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>[ / ]</kbd></li>
            </ul>
            <button
              type="button"
              onClick={() => setShortcutsOpen(false)}
              className="w-full py-2.5 rounded-xl border text-sm font-semibold cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
