import type { ModuleRow, NodeEnvelope, RadarEntry } from '../api/types'
import type { AppRoute } from '../lib/routes'

interface ModuleHomeViewProps {
  workspaceId: string
  hasProject: boolean
  selectedModule: ModuleRow | null
  nodes: NodeEnvelope[]
  inbox: NodeEnvelope[]
  radar: RadarEntry[]
  onOpenNode: (node: NodeEnvelope) => void
  onNavigate: (route: AppRoute) => void
  onNewPage: () => void
}

export function ModuleHomeView(props: ModuleHomeViewProps) {
  const scopedNodes = props.selectedModule
    ? props.nodes.filter((node) => node.moduleId === props.selectedModule!.id)
    : props.nodes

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

  if (scopedNodes.length === 0 && props.inbox.length === 0) {
    return (
      <section className="max-w-[1100px] mx-auto p-6 space-y-4">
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

  return (
    <section className="max-w-[1100px] mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">
            {props.selectedModule ? props.selectedModule.name : 'Workspace overview'}
          </h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Recent updates, open work, and items needing your attention.
          </p>
        </div>
        <div className="flex gap-2">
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
            onClick={() => props.onNavigate({ view: 'board' })}
            className="px-3 py-1.5 rounded-[6px] border text-xs cursor-pointer"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            Open board
          </button>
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
                  <span>{item.updatedBy.slice(0, 8)}</span>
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
                  <span>{typeof task.meta.assignee === 'string' ? task.meta.assignee.slice(0, 8) : 'unassigned'}</span>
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
