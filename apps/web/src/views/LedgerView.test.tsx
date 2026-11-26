// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from '../api/client'
import { LedgerView } from './LedgerView'

function setupFetchMock(opts: { verifyValid?: boolean } = {}) {
  const calls: { url: string; method: string; body?: unknown }[] = []

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const parsedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    calls.push({ url, method, body: parsedBody })

    if (url.includes('/api/v1/ledger/heatmap')) {
      return Response.json({
        from: '2026-10-26T00:00:00.000Z',
        to: '2026-11-25T00:00:00.000Z',
        groupBy: 'principal',
        items: [{ day: '2026-11-25', bucket: 'usr-1', count: 3 }]
      })
    }

    if (url.includes('/api/v1/ledger/verify')) {
      if (opts.verifyValid === false) {
        return Response.json({
          workspaceId: 'ws-1',
          valid: false,
          checkedCount: 2,
          brokenAtSeq: 3,
          reason: 'hash_mismatch'
        })
      }
      return Response.json({
        workspaceId: 'ws-1',
        valid: true,
        checkedCount: 4,
        brokenAtSeq: null,
        reason: null
      })
    }

    if (url.endsWith('/api/v1/ledger/rollback-group') && method === 'POST') {
      const body = parsedBody as {
        workspaceId: string
        reason?: string
        targets: { nodeId: string; version: number }[]
      }
      return Response.json({
        rollbackGroupId: 'grp-12345678',
        reason: body.reason ?? null,
        items: body.targets.map((target, idx) => ({
          id: target.nodeId,
          type: 'page',
          workspaceId: body.workspaceId,
          projectId: 'proj-1',
          moduleId: 'mod-1',
          key: `doc/${idx + 1}`,
          title: `Doc ${idx + 1}`,
          body: 'Restored body',
          status: 'draft',
          version: target.version + 2,
          createdBy: 'usr-1',
          updatedBy: 'usr-1',
          createdAt: '2026-11-25T00:00:00.000Z',
          updatedAt: '2026-11-25T00:00:00.000Z',
          deletedAt: null,
          dkgRef: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          meta: { lastRollbackGroupId: 'grp-12345678' }
        }))
      })
    }

    if (url.includes('/api/v1/ledger?')) {
      return Response.json({
        items: [
          {
            id: 'evt-2',
            seq: 2,
            type: 'node.updated',
            principalId: 'usr-1',
            nodeId: 'node-1',
            nodeTitle: 'Auth Spec',
            nodeKey: 'auth/spec',
            nodeType: 'page',
            moduleId: 'mod-1',
            payload: { version: 2 },
            hash: 'h2',
            createdAt: '2026-11-25T10:00:00.000Z'
          },
          {
            id: 'evt-3',
            seq: 3,
            type: 'node.updated',
            principalId: 'usr-1',
            nodeId: 'node-2',
            nodeTitle: 'Cache Spec',
            nodeKey: 'cache/spec',
            nodeType: 'page',
            moduleId: 'mod-1',
            payload: { version: 3 },
            hash: 'h3',
            createdAt: '2026-11-25T10:05:00.000Z'
          }
        ]
      })
    }

    if (url.endsWith('/api/v1/nodes/node-1/revisions')) {
      return Response.json({
        items: [
          {
            id: 'rev-1',
            nodeId: 'node-1',
            version: 1,
            snapshot: { title: 'Auth Spec v1', body: 'Line 1\nOld auth rule' },
            diff: null,
            authorPrincipalId: 'usr-1',
            causeNodeId: null,
            createdAt: '2026-11-25T09:00:00.000Z'
          },
          {
            id: 'rev-2',
            nodeId: 'node-1',
            version: 2,
            snapshot: { title: 'Auth Spec v2', body: 'Line 1\nNew broken rule' },
            diff: null,
            authorPrincipalId: 'usr-1',
            causeNodeId: null,
            createdAt: '2026-11-25T10:00:00.000Z'
          }
        ]
      })
    }

    if (url.endsWith('/api/v1/nodes/node-1/rollback') && method === 'POST') {
      return Response.json({
        id: 'node-1',
        type: 'page',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        key: 'auth/spec',
        title: 'Auth Spec v1',
        body: 'Line 1\nOld auth rule',
        status: 'draft',
        version: 3,
        createdBy: 'usr-1',
        updatedBy: 'usr-1',
        createdAt: '2026-11-25T09:00:00.000Z',
        updatedAt: '2026-11-25T10:10:00.000Z',
        deletedAt: null,
        dkgRef: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        meta: {}
      })
    }

    return Response.json({ title: 'Not found', status: 404 }, { status: 404 })
  })

  vi.stubGlobal('fetch', fetchMock)
  return { calls }
}

describe('LedgerView', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('verifies hash chain and renders valid and broken status banners', async () => {
    setupFetchMock({ verifyValid: true })
    const api = new ApiClient('test-token')
    const onRolledBack = vi.fn(async () => {})

    const { unmount } = render(
      <LedgerView api={api} workspaceId="ws-1" members={[]} modules={[]} onRolledBack={onRolledBack} />
    )

    await screen.findByText(/Auth Spec/)
    fireEvent.click(screen.getByRole('button', { name: 'Verify hash chain' }))

    await screen.findByText('Chain valid — 4 events verified')
    unmount()

    setupFetchMock({ verifyValid: false })
    render(<LedgerView api={api} workspaceId="ws-1" members={[]} modules={[]} onRolledBack={onRolledBack} />)
    await screen.findByText(/Auth Spec/)
    fireEvent.click(screen.getByRole('button', { name: 'Verify hash chain' }))

    await screen.findByText('Chain broken at seq #3: hash_mismatch')
  })

  it('shows inline Time-Travel Diff in single-node rollback confirm modal and executes rollback', async () => {
    const { calls } = setupFetchMock()
    const api = new ApiClient('test-token')
    const onRolledBack = vi.fn(async () => {})

    render(<LedgerView api={api} workspaceId="ws-1" members={[]} modules={[]} onRolledBack={onRolledBack} />)

    const rollbackBtn = await screen.findByRole('button', { name: 'Rollback to v1' })
    fireEvent.click(rollbackBtn)

    await screen.findByRole('dialog')
    await screen.findByText(/Time-Travel Diff \(v2 → v1\)/)
    await screen.findByText('- Title: Auth Spec v2')
    await screen.findByText('+ Title: Auth Spec v1')
    await screen.findByText('- New broken rule')
    await screen.findByText('+ Old auth rule')

    fireEvent.click(screen.getByRole('button', { name: 'Restore to v1' }))

    await waitFor(() => {
      expect(onRolledBack).toHaveBeenCalledTimes(1)
    })
    const rollbackCall = calls.find((c) => c.url.endsWith('/api/v1/nodes/node-1/rollback'))
    expect(rollbackCall?.body).toEqual({ version: 1 })
    await screen.findByText('Restored "Auth Spec v1" to version 1 (now v3).')
  })

  it('supports multi-select grouped rollback with optional reason', async () => {
    const { calls } = setupFetchMock()
    const api = new ApiClient('test-token')
    const onRolledBack = vi.fn(async () => {})

    render(<LedgerView api={api} workspaceId="ws-1" members={[]} modules={[]} onRolledBack={onRolledBack} />)

    const cb1 = await screen.findByRole('checkbox', { name: 'Select Auth Spec v1' })
    const cb2 = await screen.findByRole('checkbox', { name: 'Select Cache Spec v2' })
    fireEvent.click(cb1)
    fireEvent.click(cb2)

    const reasonInput = screen.getByLabelText('Rollback reason')
    fireEvent.change(reasonInput, { target: { value: 'Revert faulty agent edits' } })

    const groupBtn = screen.getByRole('button', { name: 'Rollback selected (2)' })
    fireEvent.click(groupBtn)

    await waitFor(() => {
      expect(onRolledBack).toHaveBeenCalledTimes(1)
    })

    const groupCall = calls.find((c) => c.url.endsWith('/api/v1/ledger/rollback-group'))
    expect(groupCall?.body).toEqual({
      workspaceId: 'ws-1',
      reason: 'Revert faulty agent edits',
      targets: [
        { nodeId: 'node-1', version: 1 },
        { nodeId: 'node-2', version: 2 }
      ]
    })
    await screen.findByText(/Rolled back 2 node\(s\) in group grp-1234/)
  })
})
