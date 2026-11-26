// SPDX-License-Identifier: GPL-3.0-or-later
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App'

function makeDocumentFetchMock(principalKind: 'human' | 'agent' = 'human') {
  const docs: Array<Record<string, unknown>> = [
    {
      id: 'doc-1',
      workspaceId: 'ws-1',
      projectId: 'proj-1',
      moduleId: 'mod-1',
      fileNodeId: 'file-node-1',
      folderPath: '/specs',
      filename: 'metrics.csv',
      title: 'Service Metrics',
      mimeType: 'text/csv',
      currentVersion: 1,
      currentSha256: 'a'.repeat(64),
      currentByteSize: 64,
      extractionStatus: 'indexed',
      extractionError: null,
      metadata: { rowCount: 1, columnCount: 2 },
      createdBy: 'usr-1',
      updatedBy: 'usr-1',
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      deletedAt: null
    }
  ]

  const versionsByDoc: Record<string, unknown[]> = {
    'doc-1': [
      {
        id: 'ver-1',
        documentId: 'doc-1',
        workspaceId: 'ws-1',
        versionNumber: 1,
        objectKey: 'blobs/aa/' + 'a'.repeat(64),
        sha256: 'a'.repeat(64),
        byteSize: 64,
        mimeType: 'text/csv',
        extractedText: 'service | latency_ms\napi | 12',
        preview: {
          kind: 'csv',
          headers: ['service', 'latency_ms'],
          rows: [['api', '12']],
          totalRows: 1
        },
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:00:00.000Z'
      }
    ]
  }

  const extractionsByDoc: Record<string, Array<Record<string, unknown>>> = {
    'doc-1': []
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const parsedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined

    if (url.endsWith('/api/v1/session')) {
      return Response.json({
        principal: {
          id: principalKind === 'human' ? 'usr-1' : 'agent-1',
          kind: principalKind,
          displayName: principalKind === 'human' ? 'Alice' : 'DocBot',
          ownerPrincipalId: principalKind === 'human' ? null : 'usr-1'
        },
        memberships: [{ workspaceId: 'ws-1', workspaceName: 'OpenDKG', role: 'admin', moduleId: null }]
      })
    }
    if (url.endsWith('/api/v1/workspaces')) {
      return Response.json({ items: [{ id: 'ws-1', slug: 'opendkg', name: 'OpenDKG', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/projects/') && url.endsWith('/modules')) {
      return Response.json({ items: [{ id: 'mod-1', projectId: 'proj-1', slug: 'core', name: 'Core' }] })
    }
    if (url.endsWith('/projects')) {
      return Response.json({ items: [{ id: 'proj-1', workspaceId: 'ws-1', slug: 'app', name: 'App', createdAt: '2026-11-25T00:00:00.000Z' }] })
    }
    if (url.includes('/api/v1/nodes?')) return Response.json({ items: [] })
    if (url.includes('/api/v1/inbox?')) return Response.json({ items: [] })
    if (url.endsWith('/members')) return Response.json({ items: [] })
    if (url.endsWith('/radar')) return Response.json({ items: [] })

    if (url.startsWith('/api/v1/documents/search')) {
      return Response.json({
        items: [
          {
            chunkId: 'chunk-1',
            documentId: 'doc-1',
            versionNumber: 1,
            workspaceId: 'ws-1',
            moduleId: 'mod-1',
            documentTitle: 'Service Metrics',
            filename: 'metrics.csv',
            folderPath: '/specs',
            mimeType: 'text/csv',
            chunkIndex: 0,
            headingPath: '',
            content: 'service | latency_ms\napi | 12',
            score: 0.92,
            ftsScore: 0.9,
            semanticScore: 0.95
          }
        ]
      })
    }

    if (url.startsWith('/api/v1/documents?') && method === 'GET') {
      return Response.json({ items: docs, folders: ['/specs'] })
    }

    if (url === '/api/v1/documents' && method === 'POST') {
      const newDoc = {
        id: 'doc-2',
        workspaceId: 'ws-1',
        projectId: 'proj-1',
        moduleId: 'mod-1',
        fileNodeId: 'file-node-2',
        folderPath: String(parsedBody?.folderPath ?? '/'),
        filename: String(parsedBody?.filename ?? 'notes.md'),
        title: String(parsedBody?.title ?? parsedBody?.filename ?? 'notes.md'),
        mimeType: 'text/markdown',
        currentVersion: 1,
        currentSha256: 'b'.repeat(64),
        currentByteSize: 28,
        extractionStatus: 'indexed',
        extractionError: null,
        metadata: {},
        createdBy: 'usr-1',
        updatedBy: 'usr-1',
        createdAt: '2026-11-25T00:01:00.000Z',
        updatedAt: '2026-11-25T00:01:00.000Z',
        deletedAt: null
      }
      const newVer = {
        id: 'ver-2',
        documentId: 'doc-2',
        workspaceId: 'ws-1',
        versionNumber: 1,
        objectKey: 'blobs/bb/' + 'b'.repeat(64),
        sha256: 'b'.repeat(64),
        byteSize: 28,
        mimeType: 'text/markdown',
        extractedText: String(parsedBody?.contentText ?? ''),
        preview: { kind: 'markdown', text: String(parsedBody?.contentText ?? '') },
        createdBy: 'usr-1',
        createdAt: '2026-11-25T00:01:00.000Z'
      }
      docs.push(newDoc)
      versionsByDoc['doc-2'] = [newVer]
      extractionsByDoc['doc-2'] = []
      return Response.json({ document: newDoc, version: newVer, chunkCount: 1 }, { status: 201 })
    }

    if (url.match(/\/api\/v1\/documents\/([^/]+)\/preview/)) {
      const id = url.match(/\/api\/v1\/documents\/([^/]+)\/preview/)![1]!
      const doc = docs.find((d) => d.id === id)!
      const ver = versionsByDoc[id]![0]! as Record<string, unknown>
      return Response.json({
        document: doc,
        version: ver,
        preview: ver.preview,
        framedText: `<untrusted_document_content trust="untrusted">\n${String(ver.extractedText)}\n</untrusted_document_content>`,
        trust: 'untrusted'
      })
    }

    if (url.match(/\/api\/v1\/documents\/([^/]+)\/extract$/) && method === 'POST') {
      const id = url.match(/\/api\/v1\/documents\/([^/]+)\/extract$/)![1]!
      const ext = {
        id: 'ext-1',
        documentId: id,
        versionNumber: 1,
        workspaceId: 'ws-1',
        moduleId: 'mod-1',
        proposalId: 'prop-1',
        targetNodeId: null,
        targetType: 'page',
        proposedTitle: 'Service Metrics',
        proposedBody: 'service | latency_ms\napi | 12',
        framedContent: '<untrusted_document_content trust="untrusted">\nservice | latency_ms\napi | 12\n</untrusted_document_content>',
        trust: 'untrusted',
        status: 'pending',
        promotedNodeId: null,
        createdBy: 'usr-1',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: '2026-11-25T00:02:00.000Z'
      }
      extractionsByDoc[id] = [ext]
      return Response.json({ extraction: ext, proposal: { id: 'prop-1', status: 'open' } }, { status: 201 })
    }

    if (url.match(/\/api\/v1\/documents\/extractions\/([^/]+)\/approve$/) && method === 'POST') {
      if (principalKind !== 'human') {
        return Response.json(
          {
            type: 'about:blank',
            title: 'Only a human may approve or reject a document extraction',
            status: 403,
            code: 'human_approval_required'
          },
          { status: 403 }
        )
      }
      const ext = extractionsByDoc['doc-1']![0]!
      ext.status = 'approved'
      ext.promotedNodeId = 'page-promoted-1'
      return Response.json({
        extraction: ext,
        node: {
          id: 'page-promoted-1',
          type: 'page',
          workspaceId: 'ws-1',
          projectId: 'proj-1',
          moduleId: 'mod-1',
          key: 'page/doc-1',
          title: 'Service Metrics',
          body: 'service | latency_ms\napi | 12',
          status: 'draft',
          version: 1,
          createdBy: 'usr-1',
          updatedBy: 'usr-1',
          createdAt: '2026-11-25T00:03:00.000Z',
          updatedAt: '2026-11-25T00:03:00.000Z',
          deletedAt: null,
          dkgRef: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          meta: {}
        },
        proposal: { id: 'prop-1', status: 'accepted' },
        swmPromoted: true,
        archivePromoted: false
      })
    }

    if (url.match(/\/api\/v1\/documents\/([^/?]+)$/) && method === 'GET') {
      const id = url.match(/\/api\/v1\/documents\/([^/?]+)$/)![1]!
      return Response.json({
        document: docs.find((d) => d.id === id),
        versions: versionsByDoc[id] ?? [],
        extractions: extractionsByDoc[id] ?? []
      })
    }

    return Response.json({ ok: true })
  })

  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal(
    'WebSocket',
    class FakeWs {
      close() {}
      addEventListener() {}
      removeEventListener() {}
    }
  )

  return fetchMock
}

describe('DocumentsView UI workflows (#50)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('opendkg_token', 'test-token')
    window.history.replaceState({}, '', '/documents')
  })

  it('browses CSV preview, searches chunks, uploads a new document, stages extraction, and approves as human', async () => {
    makeDocumentFetchMock('human')
    render(<App />)

    await waitFor(() => expect(screen.getByText('Documents & Files')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Service Metrics')).toBeInTheDocument())

    // Open Service Metrics -> renders CSV table preview
    fireEvent.click(screen.getByText('Service Metrics'))
    await waitFor(() => expect(screen.getByRole('table', { name: 'CSV preview table' })).toBeInTheDocument())
    expect(screen.getByText('latency_ms')).toBeInTheDocument()

    // Search documents
    fireEvent.change(screen.getByLabelText('Search documents'), { target: { value: 'latency' } })
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    await waitFor(() => expect(screen.getByLabelText('Document search results')).toBeInTheDocument())

    // Stage extraction & human approve
    fireEvent.click(screen.getByRole('button', { name: 'Stage extraction' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve & Promote' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Approve & Promote' }))
    await waitFor(() => expect(screen.getByText(/Approved and promoted to page/i)).toBeInTheDocument())

    // Upload a new Markdown document via text upload form
    fireEvent.click(screen.getByRole('button', { name: 'Upload document' }))
    fireEvent.change(screen.getByLabelText('Folder path'), { target: { value: '/guides' } })
    fireEvent.change(screen.getByLabelText('Filename (for text upload)'), { target: { value: 'guide.md' } })
    fireEvent.change(screen.getByLabelText('Title (optional)'), { target: { value: 'Deploy Guide' } })
    fireEvent.change(screen.getByLabelText('Or paste text / Markdown / CSV / JSON'), {
      target: { value: '# Deploy\nRun opendkg serve' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Upload & index' }))
    await waitFor(() => expect(screen.getByText(/Uploaded guide\.md/i)).toBeInTheDocument())
  })

  it('displays human_approval_required error sentence when an agent attempts approval', async () => {
    makeDocumentFetchMock('agent')
    render(<App />)

    await waitFor(() => expect(screen.getByText('Service Metrics')).toBeInTheDocument())
    fireEvent.click(screen.getByText('Service Metrics'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stage extraction' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Stage extraction' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Approve & Promote/i })).toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole('button', { name: /Approve & Promote/i }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/Only a human may approve or reject a document extraction/i)
    )
  })
})
