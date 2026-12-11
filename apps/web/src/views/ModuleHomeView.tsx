// SPDX-License-Identifier: GPL-3.0-or-later
import type { MemberRow, ModuleRow, NodeEnvelope, RadarEntry } from '../api/types'
import { PrincipalBadge } from '../components/PrincipalBadge'
import type { AppRoute } from '../lib/routes'

interface ModuleHomeViewProps {
  simpleMode?: boolean
  workspaceId: string
  hasProject: boolean
  selectedModule: ModuleRow | null
  nodes: NodeEnvelope[]
  inbox: NodeEnvelope[]
  radar: RadarEntry[]
  members?: MemberRow[]
  loading: boolean
  error: string | null
  onRetry: () => void
  onOpenNode: (node: NodeEnvelope) => void
  onNavigate: (route: AppRoute) => void
  onNewPage: () => void
}

export function ModuleHomeView(props: ModuleHomeViewProps) {
  const scopedNodes = props.selectedModule
    ? props.nodes.filter((node) => node.moduleId === props.selectedModule!.id)
    : props.nodes

  if (props.loading) {
    return (
      <section className="w-full p-5">
        <div
          className="rounded-[10px] border p-6"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          role="status"
        >
          <h1 className="text-lg font-semibold">Loading workspace…</h1>
          <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
            Reading projects, pages and the radar for this workspace.
          </p>
        </div>
      </section>
    )
  }

  if (props.error && scopedNodes.length === 0 && props.inbox.length === 0) {
    return (
      <section className="w-full p-5">
        <div
          className="rounded-[10px] border p-6 space-y-3"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--danger)' }}
        >
          <h1 className="text-lg font-semibold">Workspace data could not be loaded</h1>
          <p role="alert" className="text-sm" style={{ color: 'var(--danger)' }}>
            {props.error}
          </p>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            The workspace is not empty; its data is temporarily unavailable. Nothing changed.
          </p>
          <button
            type="button"
            onClick={props.onRetry}
            className="px-3.5 py-2 rounded-[6px] text-sm font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Retry
          </button>
        </div>
      </section>
    )
  }

  const recentRevisions = [...scopedNodes]
    .filter((node) => node.type === 'page' || node.type === 'decision' || node.type === 'note')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)

  const openWork = scopedNodes
    .filter((node) => node.type === 'task' && node.status !== 'done')
    .slice(0, 6)

  const activeRadar = props.selectedModule
    ? props.radar.filter((entry) => entry.module.id === props.selectedModule!.id && entry.summary)
    : props.radar.filter((entry) => entry.summary)

  const pagesCount = scopedNodes.filter((n) => n.type === 'page').length
  const decisionsCount = scopedNodes.filter((n) => n.type === 'decision').length
  const notesCount = scopedNodes.filter((n) => n.type === 'note').length
  const sidekickNotesCount = scopedNodes.filter((n) => n.type === 'note' && n.meta?.sourceType === 'dkg-mini').length
  const tasksCount = scopedNodes.filter((n) => n.type === 'task').length
  const verifiedCount = scopedNodes.filter((n) => Boolean(n.dkgRef)).length
  const totalTyped = Math.max(1, pagesCount + decisionsCount + notesCount + tasksCount)
  const memberList = props.members ?? []
  const humanCount = memberList.filter((m) => m.kind === 'human').length
  const agentCount = memberList.filter((m) => m.kind === 'agent').length

  if (scopedNodes.length === 0 && props.inbox.length === 0) {
    return (
      <section className="w-full p-5 space-y-4">
        <div
          className="rounded-[10px] border p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div>
            <h1 className="text-lg font-semibold">
              {props.selectedModule ? props.selectedModule.name : 'Workspace overview'}
            </h1>
            <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
              {props.hasProject
                ? 'Nothing has been written in this scope yet. Create the first page to establish shared team memory.'
                : 'No project exists yet. Create your first project in Settings to start adding pages and tasks.'}
            </p>
          </div>
          <button
            type="button"
            onClick={props.hasProject ? props.onNewPage : () => props.onNavigate({ view: 'settings' })}
            className="px-3.5 py-2 rounded-[6px] text-sm font-medium text-white shrink-0 cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {props.hasProject ? 'New page' : 'Create project'}
          </button>
        </div>
      </section>
    )
  }

  if (props.simpleMode) {
    const simpleRecent = [...scopedNodes]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 6)

    const primaryCards = [
      {
        icon: '📝',
        title: 'Write a Note',
        desc: 'Save a quick idea, list, or reminder',
        stat: notesCount > 0 ? `${notesCount} saved` : 'Start fresh',
        accent: '#f59e0b',
        onClick: () => props.onNavigate({ view: 'notes' })
      },
      {
        icon: '✅',
        title: 'My Tasks',
        desc: 'See what to do next and check off finished work',
        stat: openWork.length > 0 ? `${openWork.length} to do` : 'All caught up!',
        accent: '#10b981',
        onClick: () => props.onNavigate({ view: 'board' })
      },
      {
        icon: '📄',
        title: 'Create a Page',
        desc: 'Write a guide, plan, or shared document',
        stat: pagesCount > 0 ? `${pagesCount} pages` : 'Create first',
        accent: '#3b82f6',
        onClick: props.onNewPage
      },
      {
        icon: '🤖',
        title: 'Ask AI Helper',
        desc: 'Tell AI what you need and let it do the heavy lifting',
        stat: 'Ready to help',
        accent: '#8b5cf6',
        onClick: () => props.onNavigate({ view: 'workflows' })
      }
    ]

    const allTools: Array<{ icon: string; title: string; desc: string; route: AppRoute }> = [
      { icon: '🎨', title: 'Drawing Board', desc: 'Sketch ideas & diagrams', route: { view: 'whiteboard' } },
      { icon: '📂', title: 'Files & Plans', desc: 'Upload & find files', route: { view: 'documents' } },
      { icon: '📚', title: 'Study & Chat', desc: 'Ask questions on docs', route: { view: 'notebook' } },
      { icon: '👥', title: 'Team Rooms', desc: 'Chat with your team', route: { view: 'groups' } },
      {
        icon: '📬',
        title: 'Messages',
        desc: props.inbox.length > 0 ? `${props.inbox.length} waiting for you` : 'Requests & approvals',
        route: { view: 'inbox' }
      },
      { icon: '💰', title: 'Money & Grants', desc: 'Budgets & public grants', route: { view: 'finance', section: 'public' } },
      { icon: '🗺️', title: 'Idea Map', desc: 'See how things connect', route: { view: 'graph' } },
      { icon: '💻', title: 'Code & PRs', desc: 'GitHub code & issues', route: { view: 'github' } },
      { icon: '🕒', title: 'History', desc: 'See changes & undo', route: { view: 'ledger' } },
      { icon: '⚙️', title: 'Settings', desc: 'Account & sync setup', route: { view: 'settings' } }
    ]

    return (
      <section className="w-full max-w-5xl mx-auto p-6 space-y-7">
        <div className="space-y-1">
          <div className="text-[11px] font-medium uppercase tracking-wider" style={{ color: 'var(--text-disabled)' }}>
            Workspace overview
          </div>
          <h1 className="text-2xl font-bold tracking-tight">What would you like to do?</h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            Pick anything below — everything saves automatically and stays in sync with your team.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {primaryCards.map((card) => (
            <button
              key={card.title}
              type="button"
              onClick={card.onClick}
              className="rounded-xl border p-5 text-left flex flex-col justify-between gap-3 cursor-pointer transition-all hover:scale-[1.01]"
              style={{
                backgroundColor: 'var(--surface-1)',
                borderColor: 'var(--border)',
                borderTopWidth: '3px',
                borderTopColor: card.accent
              }}
            >
              <div className="space-y-2">
                <div className="text-3xl leading-none">{card.icon}</div>
                <div className="text-base font-semibold">{card.title}</div>
                <div className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {card.desc}
                </div>
              </div>
              <div className="text-xs font-medium" style={{ color: card.accent }}>
                {card.stat} →
              </div>
            </button>
          ))}
        </div>

        <div className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
            All Tools
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {allTools.map((tool) => (
              <button
                key={tool.title}
                type="button"
                onClick={() => props.onNavigate(tool.route)}
                className="rounded-xl border p-3.5 text-left space-y-1.5 cursor-pointer transition-colors hover:opacity-90"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="text-xl leading-none">{tool.icon}</div>
                <div className="text-sm font-semibold truncate">{tool.title}</div>
                <div className="text-[11px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
                  {tool.desc}
                </div>
              </button>
            ))}
          </div>
        </div>

        {simpleRecent.length > 0 && (
          <div
            className="rounded-xl border p-4 space-y-2.5"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <h2 className="text-sm font-semibold">Jump Back In</h2>
            <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
              {simpleRecent.map((node) => {
                const icon = node.type === 'task' ? '✅' : node.type === 'note' ? '📝' : '📄'
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => props.onOpenNode(node)}
                    className="w-full py-2.5 px-2 flex items-center justify-between gap-3 text-left cursor-pointer rounded-md hover:opacity-85"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <span className="text-base shrink-0">{icon}</span>
                      <span className="text-sm font-medium truncate">{node.title}</span>
                    </span>
                    <span className="text-xs shrink-0" style={{ color: 'var(--accent)' }}>
                      Open →
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </section>
    )
  }

  return (
    <section className="w-full p-5 space-y-6">
      {/* Start Here — 4 obvious everyday actions */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          {
            icon: '📝',
            title: 'Write a Note',
            desc: 'Quick idea, checklist, or reminder',
            onClick: () => props.onNavigate({ view: 'notes' })
          },
          {
            icon: '📄',
            title: 'Create a Page',
            desc: 'Write a guide, plan, or team doc',
            onClick: props.onNewPage
          },
          {
            icon: '✅',
            title: 'Manage Tasks',
            desc: 'Drag tasks across columns or mark done',
            onClick: () => props.onNavigate({ view: 'board' })
          },
          {
            icon: '🤖',
            title: 'AI Helper',
            desc: 'Chat with Chief to plan & automate',
            onClick: () => props.onNavigate({ view: 'workflows' })
          }
        ].map((card) => (
          <button
            key={card.title}
            type="button"
            onClick={card.onClick}
            className="rounded-[10px] border p-4 text-left space-y-1 cursor-pointer transition-colors hover:opacity-90"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="text-sm font-semibold">
              <span className="mr-1.5">{card.icon}</span>
              {card.title}
            </div>
            <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {card.desc}
            </div>
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">
            {props.selectedModule ? props.selectedModule.name : 'Workspace overview'}
          </h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Recent updates, open work, and items needing your attention.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={props.onNewPage}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            New page
          </button>
          <button
            type="button"
            onClick={() => props.onNavigate({ view: 'whiteboard' })}
            className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Open whiteboard
          </button>
          {sidekickNotesCount > 0 && (
            <button
              type="button"
              onClick={() => props.onNavigate({ view: 'notes' })}
              className="px-3 py-1.5 rounded-[6px] border text-xs font-medium cursor-pointer"
              style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
            >
              Sidekick Intake ({sidekickNotesCount})
            </button>
          )}
          {!props.simpleMode && (
            <button
              type="button"
              onClick={() =>
                props.onNavigate(
                  props.selectedModule
                    ? { view: 'graph', rootNodeId: props.selectedModule.id, depth: 2 }
                    : { view: 'graph' }
                )
              }
              className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              {props.selectedModule ? 'Module Subgraph' : 'Open DKG Graph'}
            </button>
          )}
          <button
            type="button"
            onClick={() => props.onNavigate({ view: 'board' })}
            className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Open board
          </button>
        </div>
      </div>

      {/* Workspace Pulse strip (zero jargon) */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-[10px] border p-3.5 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
          <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Total Items
          </div>
          <div className="text-2xl font-semibold tabular-nums">{scopedNodes.length}</div>
          <div className="h-1.5 rounded-full overflow-hidden flex" style={{ backgroundColor: 'var(--surface-2)' }}>
            <div style={{ width: `${(pagesCount / totalTyped) * 100}%`, backgroundColor: 'var(--chart-page)' }} />
            <div style={{ width: `${(decisionsCount / totalTyped) * 100}%`, backgroundColor: 'var(--chart-decision)' }} />
            <div style={{ width: `${(tasksCount / totalTyped) * 100}%`, backgroundColor: 'var(--chart-task)' }} />
            <div style={{ width: `${(notesCount / totalTyped) * 100}%`, backgroundColor: 'var(--chart-note)' }} />
          </div>
        </div>

        <div className="rounded-[10px] border p-3.5 space-y-1" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
          <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Verified Provenance
          </div>
          <div className="text-2xl font-semibold tabular-nums" style={{ color: 'var(--chart-dkg-archive)' }}>
            {verifiedCount}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
            {pagesCount} pages · {decisionsCount} decisions
          </div>
        </div>

        <div className="rounded-[10px] border p-3.5 space-y-1" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
          <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Open Tasks
          </div>
          <div className="text-2xl font-semibold tabular-nums" style={{ color: 'var(--chart-task)' }}>
            {openWork.length}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
            {notesCount} cards in Notes
          </div>
        </div>

        <div className="rounded-[10px] border p-3.5 space-y-1.5" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
          <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
            Humans &amp; Agents
          </div>
          <div className="text-2xl font-semibold tabular-nums">{memberList.length || 1}</div>
          <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
            {humanCount} human{humanCount === 1 ? '' : 's'} · {agentCount} agent{agentCount === 1 ? '' : 's'}
          </div>
          {memberList.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {memberList.slice(0, 4).map((m) => (
                <span
                  key={m.membershipId}
                  className="px-1.5 py-0.5 rounded text-[10px] border"
                  style={{
                    borderColor: m.kind === 'agent' ? 'rgba(139, 92, 246, 0.45)' : 'var(--border)',
                    backgroundColor: m.kind === 'agent' ? 'rgba(139, 92, 246, 0.12)' : 'var(--surface-2)',
                    color: m.kind === 'agent' ? '#a78bfa' : 'var(--text-secondary)'
                  }}
                >
                  {m.kind === 'agent' ? 'AI · ' : ''}
                  {m.displayName}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Band 1: What changed */}
      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          What changed
        </h2>
        {recentRevisions.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No recent page or note revisions.
          </p>
        ) : (
          <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {recentRevisions.map((item) => (
              <li key={item.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                <button
                  type="button"
                  onClick={() => props.onOpenNode(item)}
                  className="text-left truncate cursor-pointer hover:underline"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="text-xs mr-2 px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
                    {item.type}
                  </span>
                  {item.title || item.key}
                </button>
                <div className="flex items-center gap-3 text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                  <span>v{item.version}</span>
                  <PrincipalBadge principalId={item.updatedBy} members={memberList} />
                  <span>{new Date(item.updatedAt).toLocaleDateString()}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Band 2: What is open */}
      <div className="rounded-[10px] border p-4 space-y-2" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          What is open
        </h2>
        {openWork.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            No open tasks in this view.
          </p>
        ) : (
          <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {openWork.map((task) => (
              <li key={task.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                <button
                  type="button"
                  onClick={() => props.onOpenNode(task)}
                  className="text-left truncate cursor-pointer hover:underline"
                >
                  {task.title || task.key}
                </button>
                <div className="flex items-center gap-2 text-xs shrink-0" style={{ color: 'var(--text-secondary)' }}>
                  <span className="px-2 py-0.5 rounded border" style={{ borderColor: 'var(--border)' }}>
                    {task.status.replace('_', ' ')}
                  </span>
                  <PrincipalBadge
                    principalId={typeof task.meta.assignee === 'string' ? task.meta.assignee : null}
                    members={memberList}
                    emptyLabel="unassigned"
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Band 3: What needs you */}
      <div className="rounded-[10px] border p-4 space-y-3" style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}>
        <h2 className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
          What needs you
        </h2>
        {props.inbox.length === 0 && activeRadar.length === 0 ? (
          <p className="text-xs" style={{ color: 'var(--text-disabled)' }}>
            Inbox clear and no module alerts.
          </p>
        ) : (
          <div className="space-y-2">
            {props.inbox.map((handoff) => (
              <div
                key={handoff.id}
                className="flex items-center justify-between gap-3 rounded-[6px] border px-3 py-2 text-sm"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <span className="truncate">{handoff.title}</span>
                <button
                  type="button"
                  onClick={() => props.onNavigate({ view: 'inbox' })}
                  className="text-xs cursor-pointer shrink-0"
                  style={{ color: 'var(--accent)' }}
                >
                  Review in inbox
                </button>
              </div>
            ))}
            {activeRadar.map((entry) => (
              <div
                key={entry.module.id}
                className="rounded-[6px] border px-3 py-2 text-xs space-y-1"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <strong>{entry.module.name}:</strong> {entry.summary!.summary}
                  </span>
                  <span style={{ color: 'var(--text-disabled)' }}>
                    {new Date(entry.summary!.updatedAt).toLocaleDateString()}
                  </span>
                </div>
                {(entry.summary!.completedInterfaces?.length ||
                  entry.summary!.activeBlockers?.length ||
                  entry.summary!.specChanges?.length) ? (
                  <div className="flex flex-wrap gap-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {entry.summary!.completedInterfaces?.map((item) => (
                      <span key={`if-${item}`} className="px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--success)', color: 'var(--success)' }}>
                        Ready: {item}
                      </span>
                    ))}
                    {entry.summary!.activeBlockers?.map((item) => (
                      <span key={`blk-${item}`} className="px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                        Blocker: {item}
                      </span>
                    ))}
                    {entry.summary!.specChanges?.map((item) => (
                      <span key={`spc-${item}`} className="px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}>
                        Spec update: {item}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
