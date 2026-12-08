// SPDX-License-Identifier: GPL-3.0-or-later
export type AppRoute =
  | { view: 'overview'; workspaceId?: string }
  | { view: 'module'; workspaceId: string; moduleId: string }
  | { view: 'page'; nodeKey?: string }
  | { view: 'notebook'; notebookId?: string }
  | { view: 'whiteboard'; whiteboardId?: string }
  | { view: 'documents'; documentId?: string }
  | { view: 'notes' }
  | { view: 'board' }
  | { view: 'inbox' }
  | { view: 'groups' }
  | { view: 'github' }
  | { view: 'workflows' }
  | { view: 'graph'; rootNodeId?: string; depth?: 1 | 2 | 3 }
  | { view: 'ledger' }
  | { view: 'finance'; section?: 'team' | 'public' }
  | { view: 'settings' }

export function parseRoute(pathname: string): AppRoute {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/' || clean === '/w') return { view: 'overview' }
  const parts = clean.slice(1).split('/').map((part) => decodeURIComponent(part))

  if (parts[0] === 'w' && parts[1] && parts[2] === 'm' && parts[3]) {
    return { view: 'module', workspaceId: parts[1], moduleId: parts[3] }
  }
  if (parts[0] === 'w' && parts[1]) {
    return { view: 'overview', workspaceId: parts[1] }
  }
  if (parts[0] === 'p') {
    return { view: 'page', nodeKey: parts.slice(1).join('/') || undefined }
  }
  if ((parts[0] === 'n' || parts[0] === 'notebook') && parts[1]) {
    return { view: 'notebook', notebookId: parts[1] }
  }
  if (parts[0] === 'n' || parts[0] === 'notebook') {
    return { view: 'notebook' }
  }
  if ((parts[0] === 'wb' || parts[0] === 'whiteboard') && parts[1]) {
    return { view: 'whiteboard', whiteboardId: parts[1] }
  }
  if (parts[0] === 'wb' || parts[0] === 'whiteboard') {
    return { view: 'whiteboard' }
  }
  if (parts[0] === 'documents' && parts[1]) {
    return { view: 'documents', documentId: parts[1] }
  }
  if (parts[0] === 'documents') {
    return { view: 'documents' }
  }
  if (parts[0] === 'notes') return { view: 'notes' }
  if (parts[0] === 'board') return { view: 'board' }
  if (parts[0] === 'inbox') return { view: 'inbox' }
  if (parts[0] === 'groups') return { view: 'groups' }
  if (parts[0] === 'github') return { view: 'github' }
  if (parts[0] === 'workflows') return { view: 'workflows' }
  if (parts[0] === 'graph') {
    const rootNodeId = parts[1] || undefined
    const parsedDepth = parts[2] ? Number(parts[2]) : undefined
    const depth = parsedDepth === 1 || parsedDepth === 2 || parsedDepth === 3 ? parsedDepth : undefined
    return rootNodeId ? { view: 'graph', rootNodeId, ...(depth ? { depth } : {}) } : { view: 'graph' }
  }
  if (parts[0] === 'ledger') return { view: 'ledger' }
  if (parts[0] === 'finance') {
    const section = parts[1] === 'public' ? 'public' : 'team'
    return { view: 'finance', section }
  }
  if (parts[0] === 'settings') return { view: 'settings' }
  return { view: 'overview' }
}

export function routeToPath(route: AppRoute): string {
  switch (route.view) {
    case 'overview':
      return route.workspaceId ? `/w/${encodeURIComponent(route.workspaceId)}` : '/'
    case 'module':
      return `/w/${encodeURIComponent(route.workspaceId)}/m/${encodeURIComponent(route.moduleId)}`
    case 'page':
      return route.nodeKey
        ? `/p/${route.nodeKey.split('/').map(encodeURIComponent).join('/')}`
        : '/p'
    case 'notebook':
      return route.notebookId ? `/n/${encodeURIComponent(route.notebookId)}` : '/n'
    case 'whiteboard':
      return route.whiteboardId ? `/wb/${encodeURIComponent(route.whiteboardId)}` : '/wb'
    case 'documents':
      return route.documentId ? `/documents/${encodeURIComponent(route.documentId)}` : '/documents'
    case 'notes':
      return '/notes'
    case 'board':
      return '/board'
    case 'inbox':
      return '/inbox'
    case 'groups':
      return '/groups'
    case 'github':
      return '/github'
    case 'workflows':
      return '/workflows'
    case 'graph':
      return route.rootNodeId
        ? `/graph/${encodeURIComponent(route.rootNodeId)}${route.depth ? `/${route.depth}` : ''}`
        : '/graph'
    case 'ledger':
      return '/ledger'
    case 'finance':
      return route.section === 'public' ? '/finance/public' : '/finance/team'
    case 'settings':
      return '/settings'
  }
}
