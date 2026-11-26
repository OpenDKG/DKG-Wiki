// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { App } from '../src/App'

function makeEmptyYjsBase64(): string {
  const doc = new Y.Doc()
  doc.getMap('elements')
  doc.getArray('order')
  const bytes = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return Buffer.from(bytes).toString('base64')
}

function makeSeededYjsBase64(): string {
  const doc = new Y.Doc()
  doc.transact(() => {
    doc.getMap('elements').set('el-card-pub', {
      id: 'el-card-pub',
      kind: 'smart_card',
      x: 60,
      y: 60,
      w: 240,
      h: 112,
      cardId: 'card-pub',
      refNodeId: 'task-1',
      cardLabel: 'task',
      text: 'Verify WS handshake'
    })
    doc.getMap('elements').set('el-card-sec', {
      id: 'el-card-sec',
      kind: 'smart_card',
      x: 340,
      y: 60,
      w: 240,
      h: 112,
      cardId: 'card-sec',
      refNodeId: 'secret-1',
      cardLabel: 'decision',
      text: 'Restricted'
    })
    doc.getArray('order').push(['el-card-pub', 'el-card-sec'])
  })
  const bytes = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return Buffer.from(bytes).toString('base64')
}

describe('WhiteboardView UI: lazy route, canvas tools, undo, Smart Cards, exports, and snapshot restore (#48)', () => {
  beforeEach(() => {
    localStorage.setItem('opendkg_token', 'opd_valid_wb')
    window.history.replaceState({}, '', '/')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('navigates to lazy WhiteboardView, creates elements with local Undo, clicks live Smart Card into ContextDrawer, exports SVG, and restores snapshot', async () => {
    const emptyState = makeEmptyYjsBase64()
    const seededState = makeSeededYjsBase64()
    const calls: { url: string; method: string; body?: unknown }[] = []

    const taskNode = {
      id: 'task-1',
      type: 'task',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      key: 'task/1',
      title: 'Verify WS handshake',
      body: '',
      status: 'in_progress',
      version: 1,
      createdBy: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      deletedAt: null,
      dkgRef: 'ual:dkg:123',
      leaseOwner: null,
      leaseExpiresAt: null,
      meta: {}
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
      calls.push({ url, method, body })

      if (url.endsWith('/api/v1/session')) {
        return Response.json({
          principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
          memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
        })
      }
      if (url.endsWith('/api/v1/workspaces')) {
        return Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
      }
      if (url.endsWith('/projects')) {
        return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'core', name: 'Core', createdAt: '2026-11-25T00:00:00.000Z' }] })
      }
      if (url.includes('/projects/') && url.endsWith('/modules')) {
        return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'api', name: 'API' }] })
      }
      if (url.includes('/api/v1/nodes?')) {
        return Response.json({ items: [taskNode] })
      }
      if (url.includes('/api/v1/inbox?') || url.endsWith('/members') || url.endsWith('/radar')) {
        return Response.json({ items: [] })
      }
      if (url.includes('/api/v1/whiteboards?') && method === 'GET') {
        return Response.json({
          items: [
            {
              id: 'wb-1',
              nodeId: 'node-wb-1',
              workspaceId: 'ws-1',
              projectId: 'proj-1',
              moduleId: 'mod-1',
              title: 'System Whiteboard',
              sceneId: 'scene-1',
              snapshotRevision: 2,
              pendingUpdatesCount: 0,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z'
            }
          ]
        })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1') && method === 'GET') {
        return Response.json({
          whiteboard: {
            id: 'wb-1',
            nodeId: 'node-wb-1',
            workspaceId: 'ws-1',
            projectId: 'proj-1',
            moduleId: 'mod-1',
            title: 'System Whiteboard',
            sceneId: 'scene-1',
            snapshotRevision: 2,
            pendingUpdatesCount: 0,
            createdBy: 'usr-1',
            createdAt: '2026-11-25T00:00:00.000Z',
            updatedAt: '2026-11-25T00:00:00.000Z'
          },
          stateBase64: seededState,
          snapshotRevision: 2,
          pendingUpdatesCount: 0,
          cards: [
            {
              id: 'card-pub',
              whiteboardId: 'wb-1',
              cardNodeId: 'cn-1',
              elementId: 'el-card-pub',
              refNodeId: 'task-1',
              x: 60,
              y: 60,
              w: 240,
              h: 112,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z',
              available: true,
              label: 'task',
              node: {
                id: 'task-1',
                type: 'task',
                key: 'task/1',
                title: 'Verify WS handshake',
                status: 'in_progress',
                moduleId: 'mod-1',
                updatedAt: '2026-11-25T00:00:00.000Z',
                dkgRef: 'ual:dkg:123',
                meta: {}
              }
            },
            {
              id: 'card-sec',
              whiteboardId: 'wb-1',
              cardNodeId: 'cn-2',
              elementId: 'el-card-sec',
              refNodeId: 'secret-1',
              x: 340,
              y: 60,
              w: 240,
              h: 112,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z',
              available: false,
              label: 'not available',
              node: null
            }
          ],
          snapshots: [
            {
              id: 'snap-2',
              whiteboardId: 'wb-1',
              revision: 2,
              stateBase64: seededState,
              elementCount: 2,
              restoredFromRevision: null,
              reason: 'manual',
              authorPrincipalId: 'usr-1',
              createdAt: '2026-11-25T00:05:00.000Z'
            },
            {
              id: 'snap-1',
              whiteboardId: 'wb-1',
              revision: 1,
              stateBase64: emptyState,
              elementCount: 0,
              restoredFromRevision: null,
              reason: 'init',
              authorPrincipalId: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z'
            }
          ]
        })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1/updates') && method === 'POST') {
        return Response.json({ update: { seq: 1 }, snapshotCreated: null, whiteboard: { id: 'wb-1' } })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1/export') && method === 'POST') {
        return Response.json({
          fileNode: { id: 'file-1', type: 'file', key: 'file/wb-1.svg', title: 'System Whiteboard (SVG)' },
          link: { id: 'lnk-1', fromNodeId: 'node-wb-1', toNodeId: 'file-1', relation: 'produced' },
          format: 'svg',
          mimeType: 'image/svg+xml',
          byteLength: 128,
          fileName: 'system-whiteboard.svg',
          contentBase64: Buffer.from('<svg></svg>').toString('base64'),
          contentText: '<svg></svg>'
        })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1/snapshots/1/restore') && method === 'POST') {
        return Response.json({
          snapshot: {
            id: 'snap-3',
            whiteboardId: 'wb-1',
            revision: 3,
            stateBase64: emptyState,
            elementCount: 0,
            restoredFromRevision: 1,
            reason: 'restore',
            authorPrincipalId: 'usr-1',
            createdAt: '2026-11-25T00:10:00.000Z'
          },
          whiteboard: {
            id: 'wb-1',
            nodeId: 'node-wb-1',
            workspaceId: 'ws-1',
            projectId: 'proj-1',
            moduleId: 'mod-1',
            title: 'System Whiteboard',
            sceneId: 'scene-1',
            snapshotRevision: 3,
            pendingUpdatesCount: 0,
            createdBy: 'usr-1',
            createdAt: '2026-11-25T00:00:00.000Z',
            updatedAt: '2026-11-25T00:10:00.000Z'
          }
        })
      }
      if (url.includes('/chat')) {
        return Response.json({ items: [] })
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Whiteboard' })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Whiteboard' }))

    await waitFor(() => {
      expect(screen.getByTestId('whiteboard-canvas')).toBeInTheDocument()
      expect(screen.getByText('Verify WS handshake')).toBeInTheDocument()
    })

    // Unreadable Smart Card degrades to "not available"
    expect(screen.getByTestId('smart-card-el-card-sec')).toHaveTextContent('not available')

    // Click live Smart Card -> opens Right Contextual Drawer
    fireEvent.click(screen.getByTestId('smart-card-el-card-pub'))
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Context inspector' })).toBeInTheDocument()
    })

    // Create a sticky note on the canvas and undo/redo via Yjs UndoManager
    fireEvent.click(screen.getByRole('button', { name: 'Sticky' }))
    fireEvent.pointerDown(screen.getByTestId('whiteboard-canvas'), { clientX: 120, clientY: 200 })
    await waitFor(() => {
      expect(screen.getByText('Sticky note')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => {
      expect(screen.queryByText('Sticky note')).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    await waitFor(() => {
      expect(screen.getByText('Sticky note')).toBeInTheDocument()
    })

    // Export SVG
    fireEvent.click(screen.getByRole('button', { name: 'Export SVG' }))
    await waitFor(() => {
      expect(screen.getByText('system-whiteboard.svg')).toBeInTheDocument()
    })

    // Open snapshot history and restore revision #1 non-destructively
    fireEvent.click(screen.getByRole('button', { name: /History \(2\)/ }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Restore #1' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Restore #1' }))
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/snapshots/1/restore') && c.method === 'POST')).toBe(true)
      expect(screen.getByText(/restored from #1/)).toBeInTheDocument()
    })
  })

  it('keeps remote Yjs updates untouched by local Undo, renders awareness cursors, and live-updates Smart Cards on node:<id> WS events', async () => {
    const emptyState = makeEmptyYjsBase64()
    const seededState = makeSeededYjsBase64()
    let currentCardTitle = 'Initial Task Title'

    class MockWebSocket {
      static OPEN = 1
      readyState = 1
      listeners = new Map<string, Array<(evt: unknown) => void>>()
      sent: string[] = []

      constructor(public url: string, public protocols?: string | string[]) {
        MockWebSocket.instances.push(this)
        setTimeout(() => {
          this.emit('open', {})
          if (decodeURIComponent(url).includes('topic=whiteboard:')) {
            this.emit('message', {
              data: JSON.stringify({
                type: 'yjs.sync',
                whiteboardId: 'wb-1',
                clientId: 'me-1',
                stateBase64: seededState,
                snapshotRevision: 1,
                canWrite: true,
                awareness: [
                  {
                    clientId: 'peer-2',
                    principalId: 'usr-2',
                    displayName: 'Bob',
                    state: { name: 'Bob', color: '#10b981', cursor: { x: 180, y: 220 } }
                  }
                ]
              })
            })
          }
        }, 0)
      }

      static instances: MockWebSocket[] = []

      addEventListener(type: string, cb: (evt: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(cb)
        this.listeners.set(type, list)
      }

      send(data: string) {
        this.sent.push(data)
      }

      close() {
        this.readyState = 3
      }

      emit(type: string, evt: unknown) {
        for (const cb of this.listeners.get(type) ?? []) cb(evt)
      }
    }
    MockWebSocket.instances = []
    vi.stubGlobal('WebSocket', MockWebSocket)

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'

      if (url.endsWith('/api/v1/session')) {
        return Response.json({
          principal: { id: 'usr-1', kind: 'human', displayName: 'Alice', ownerPrincipalId: null },
          memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
        })
      }
      if (url.endsWith('/api/v1/workspaces')) {
        return Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
      }
      if (url.endsWith('/projects')) {
        return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'core', name: 'Core', createdAt: '2026-11-25T00:00:00.000Z' }] })
      }
      if (url.includes('/projects/') && url.endsWith('/modules')) {
        return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'api', name: 'API' }] })
      }
      if (url.includes('/api/v1/whiteboards?') && method === 'GET') {
        return Response.json({
          items: [
            {
              id: 'wb-1',
              nodeId: 'node-wb-1',
              workspaceId: 'ws-1',
              projectId: 'proj-1',
              moduleId: 'mod-1',
              title: 'Realtime Board',
              sceneId: 'scene-1',
              snapshotRevision: 1,
              pendingUpdatesCount: 0,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z'
            }
          ]
        })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1') && method === 'GET') {
        return Response.json({
          whiteboard: {
            id: 'wb-1',
            nodeId: 'node-wb-1',
            workspaceId: 'ws-1',
            projectId: 'proj-1',
            moduleId: 'mod-1',
            title: 'Realtime Board',
            sceneId: 'scene-1',
            snapshotRevision: 1,
            pendingUpdatesCount: 0,
            createdBy: 'usr-1',
            createdAt: '2026-11-25T00:00:00.000Z',
            updatedAt: '2026-11-25T00:00:00.000Z'
          },
          stateBase64: emptyState,
          snapshotRevision: 1,
          pendingUpdatesCount: 0,
          cards: [
            {
              id: 'card-pub',
              whiteboardId: 'wb-1',
              cardNodeId: 'cn-1',
              elementId: 'el-card-pub',
              refNodeId: 'task-1',
              x: 60,
              y: 60,
              w: 240,
              h: 112,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z',
              available: true,
              label: 'task',
              node: {
                id: 'task-1',
                type: 'task',
                key: 'task/1',
                title: currentCardTitle,
                status: 'in_progress',
                moduleId: 'mod-1',
                updatedAt: '2026-11-25T00:00:00.000Z',
                dkgRef: null,
                meta: {}
              }
            }
          ],
          snapshots: []
        })
      }
      if (url.endsWith('/api/v1/whiteboards/wb-1/cards') && method === 'GET') {
        return Response.json({
          items: [
            {
              id: 'card-pub',
              whiteboardId: 'wb-1',
              cardNodeId: 'cn-1',
              elementId: 'el-card-pub',
              refNodeId: 'task-1',
              x: 60,
              y: 60,
              w: 240,
              h: 112,
              createdBy: 'usr-1',
              createdAt: '2026-11-25T00:00:00.000Z',
              updatedAt: '2026-11-25T00:00:00.000Z',
              available: true,
              label: 'task',
              node: {
                id: 'task-1',
                type: 'task',
                key: 'task/1',
                title: currentCardTitle,
                status: 'done',
                moduleId: 'mod-1',
                updatedAt: '2026-11-25T00:01:00.000Z',
                dkgRef: null,
                meta: {}
              }
            }
          ]
        })
      }
      return Response.json({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Whiteboard' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Whiteboard' }))

    await waitFor(() => {
      expect(screen.getByTestId('awareness-cursor-peer-2')).toHaveTextContent('Bob')
      expect(screen.getByText('Initial Task Title')).toBeInTheDocument()
    })

    const wbSocket = MockWebSocket.instances.find((ws) => decodeURIComponent(ws.url).includes('topic=whiteboard:'))!
    expect(wbSocket).toBeDefined()

    // Remote collaborator adds a box via WS yjs.update
    const remoteDoc = new Y.Doc()
    remoteDoc.transact(() => {
      remoteDoc.getMap('elements').set('remote-rect', {
        id: 'remote-rect',
        kind: 'rect',
        x: 300,
        y: 220,
        w: 160,
        h: 80,
        text: 'Remote Collaborator Box'
      })
      remoteDoc.getArray('order').push(['remote-rect'])
    })
    wbSocket.emit('message', {
      data: JSON.stringify({
        type: 'yjs.update',
        whiteboardId: 'wb-1',
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(remoteDoc)).toString('base64'),
        authorPrincipalId: 'usr-2',
        seq: 2
      })
    })
    remoteDoc.destroy()

    await waitFor(() => {
      expect(screen.getByText('Remote Collaborator Box')).toBeInTheDocument()
    })

    // Local user adds a sticky note, then clicks Undo -> only local sticky note is undone, remote box remains!
    fireEvent.click(screen.getByRole('button', { name: 'Sticky' }))
    fireEvent.pointerDown(screen.getByTestId('whiteboard-canvas'), { clientX: 90, clientY: 140 })
    await waitFor(() => expect(screen.getByText('Sticky note')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => {
      expect(screen.queryByText('Sticky note')).not.toBeInTheDocument()
      expect(screen.getByText('Remote Collaborator Box')).toBeInTheDocument()
    })

    // Smart Card subscribed to node:task-1 receives node update event -> refreshes card live
    currentCardTitle = 'Updated Live Task Title'
    wbSocket.emit('message', {
      data: JSON.stringify({
        type: 'event',
        seq: 5,
        event: {
          id: 'evt-5',
          seq: 5,
          type: 'node.updated',
          workspaceId: 'ws-1',
          principalId: 'usr-2',
          nodeId: 'task-1',
          createdAt: '2026-11-25T00:01:00.000Z'
        }
      })
    })
    await waitFor(() => {
      expect(screen.getByText('Updated Live Task Title')).toBeInTheDocument()
    })
  })
})
