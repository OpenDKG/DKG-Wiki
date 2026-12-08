// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { formatErrorSentence, type ApiClient } from '../api/client'
import { setOpenDkgDragData } from '../lib/dnd'
import type {
  DocumentExtractionRow,
  DocumentPreviewResponse,
  DocumentRow,
  DocumentSearchHit,
  DocumentVersionRow,
  ModuleRow,
  NodeEnvelope
} from '../api/types'

interface DocumentsViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  moduleId: string | null
  modules: ModuleRow[]
  principalKind: 'human' | 'agent' | 'system'
  documentId?: string
  onSelectDocument?: (documentId: string | undefined) => void
  onOpenNode: (node: NodeEnvelope) => void
  onPromoted: () => Promise<void>
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function DocumentsView(props: DocumentsViewProps) {
  const [documents, setDocuments] = useState<DocumentRow[]>([])
  const [workspaceDocs, setWorkspaceDocs] = useState<NodeEnvelope[]>([])
  const [previewWorkspaceDoc, setPreviewWorkspaceDoc] = useState<NodeEnvelope | null>(null)
  const [docCategoryTab, setDocCategoryTab] = useState<'all' | 'plans' | 'handoffs' | 'research' | 'files'>('all')
  const [docSort, setDocSort] = useState<'newest' | 'title' | 'category'>('newest')
  const [folders, setFolders] = useState<string[]>([])
  const [selectedFolder, setSelectedFolder] = useState<string>('')
  const [filterModuleId, setFilterModuleId] = useState<string>(props.moduleId ?? '')

  const [selectedDoc, setSelectedDoc] = useState<DocumentRow | null>(null)
  const [versions, setVersions] = useState<DocumentVersionRow[]>([])
  const [extractions, setExtractions] = useState<DocumentExtractionRow[]>([])
  const [activeVersionNum, setActiveVersionNum] = useState<number | undefined>(undefined)
  const [previewData, setPreviewData] = useState<DocumentPreviewResponse | null>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [pdfViewMode, setPdfViewMode] = useState<'object' | 'extracted'>('extracted')

  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploadFilename, setUploadFilename] = useState('')
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadFolder, setUploadFolder] = useState('/')
  const [uploadModuleId, setUploadModuleId] = useState<string>(props.moduleId ?? '')
  const [uploadText, setUploadText] = useState('')

  const [newVersionFile, setNewVersionFile] = useState<File | null>(null)
  const [newVersionText, setNewVersionText] = useState('')

  const [searchQuery, setSearchQuery] = useState('')
  const [searchMode, setSearchMode] = useState<'hybrid' | 'fts' | 'semantic'>('hybrid')
  const [searchHits, setSearchHits] = useState<DocumentSearchHit[] | null>(null)

  const [targetType, setTargetType] = useState<'page' | 'note'>('page')
  const [publishToArchive, setPublishToArchive] = useState(false)

  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    setFilterModuleId(props.moduleId ?? '')
    setUploadModuleId(props.moduleId ?? '')
  }, [props.moduleId])

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [blobUrl])

  const loadList = useCallback(async () => {
    if (!props.workspaceId) return
    setLoading(true)
    setError(null)
    try {
      const res = await props.api.listDocuments(props.workspaceId, {
        moduleId: filterModuleId || undefined,
        folderPath: selectedFolder || undefined
      })
      setDocuments(res.items)
      setFolders(res.folders)
      if (typeof props.api.listNodes === 'function') {
        const nodeRes = await props.api.listNodes(props.workspaceId, { limit: 150 }).catch(() => ({ items: [] }))
        const classified = nodeRes.items.filter(
          (n) =>
            n.deletedAt === null &&
            (n.type === 'handoff' ||
              n.meta?.docCategory === 'plans' ||
              n.meta?.docCategory === 'handoffs' ||
              n.meta?.docCategory === 'research' ||
              n.key.startsWith('plans/') ||
              n.key.startsWith('handoffs/') ||
              n.key.startsWith('research/'))
        )
        setWorkspaceDocs(classified)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setLoading(false)
    }
  }, [props.api, props.workspaceId, filterModuleId, selectedFolder])

  const loadDocumentDetail = useCallback(
    async (docId: string, version?: number) => {
      setError(null)
      try {
        const [detail, prev] = await Promise.all([
          props.api.getDocument(docId),
          props.api.getDocumentPreview(docId, version)
        ])
        setSelectedDoc(detail.document)
        setVersions(detail.versions)
        setExtractions(detail.extractions)
        setActiveVersionNum(prev.version.versionNumber)
        setPreviewData(prev)

        setBlobUrl((oldUrl) => {
          if (oldUrl) URL.revokeObjectURL(oldUrl)
          return null
        })

        const mime = prev.version.mimeType
        if (mime.startsWith('image/') || mime === 'application/pdf') {
          try {
            const blob = await props.api.fetchDocumentContentBlob(docId, prev.version.versionNumber)
            if (typeof URL.createObjectURL === 'function') {
              setBlobUrl(URL.createObjectURL(blob))
            }
          } catch {
            // Blob preview optional in non-blob environments
          }
        }
      } catch (err) {
        setError(formatErrorSentence(err))
      }
    },
    [props.api]
  )

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    if (props.documentId) {
      void loadDocumentDetail(props.documentId)
    }
  }, [props.documentId, loadDocumentDetail])

  const moduleNameById = useMemo(
    () => new Map(props.modules.map((m) => [m.id, m.name])),
    [props.modules]
  )

  const handleUpload = async (event: FormEvent) => {
    event.preventDefault()
    if (!props.workspaceId || !props.projectId) return
    if (!uploadFile && uploadText.trim().length === 0) {
      setError('Choose a file or enter text content to upload.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.uploadDocument({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        moduleId: uploadModuleId || null,
        folderPath: uploadFolder.trim() || '/',
        filename: uploadFile ? uploadFile.name : uploadFilename.trim() || 'untitled.md',
        title: uploadTitle.trim() || undefined,
        file: uploadFile ?? undefined,
        contentText: uploadFile ? undefined : uploadText
      })
      setUploadOpen(false)
      setUploadFile(null)
      setUploadFilename('')
      setUploadTitle('')
      setUploadText('')
      setNotice(`Uploaded ${res.document.filename} (v${res.version.versionNumber}, ${res.chunkCount} chunk(s)).`)
      await loadList()
      props.onSelectDocument?.(res.document.id)
      await loadDocumentDetail(res.document.id)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleUploadVersion = async (event: FormEvent) => {
    event.preventDefault()
    if (!selectedDoc) return
    if (!newVersionFile && newVersionText.trim().length === 0) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.uploadDocumentVersion(selectedDoc.id, {
        file: newVersionFile ?? undefined,
        filename: newVersionFile ? newVersionFile.name : selectedDoc.filename,
        mimeType: newVersionFile ? undefined : selectedDoc.mimeType,
        contentText: newVersionFile ? undefined : newVersionText
      })
      setNewVersionFile(null)
      setNewVersionText('')
      setNotice(`Uploaded version v${res.version.versionNumber} (${res.chunkCount} chunk(s)).`)
      await loadList()
      await loadDocumentDetail(selectedDoc.id, res.version.versionNumber)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleSearch = async (event: FormEvent) => {
    event.preventDefault()
    if (!searchQuery.trim() || !props.workspaceId) {
      setSearchHits(null)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await props.api.searchDocuments(props.workspaceId, searchQuery.trim(), {
        moduleId: filterModuleId || undefined,
        mode: searchMode
      })
      setSearchHits(res.items)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleStageExtraction = async () => {
    if (!selectedDoc) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.extractDocument(selectedDoc.id, {
        versionNumber: activeVersionNum,
        targetType
      })
      setNotice(`Staged untrusted extraction (${res.extraction.id.slice(0, 8)}) awaiting human review.`)
      await loadDocumentDetail(selectedDoc.id, activeVersionNum)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleApproveExtraction = async (extraction: DocumentExtractionRow) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.approveDocumentExtraction(extraction.id, {
        targetType: extraction.targetType === 'note' ? 'note' : 'page',
        publishToArchive
      })
      setNotice(`Approved and promoted to ${res.node.type} "${res.node.title || res.node.key}".`)
      await loadDocumentDetail(extraction.documentId, activeVersionNum)
      await props.onPromoted()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRejectExtraction = async (extraction: DocumentExtractionRow) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await props.api.rejectDocumentExtraction(extraction.id, 'Rejected in review')
      setNotice('Extraction rejected; no knowledge nodes or memory were modified.')
      await loadDocumentDetail(extraction.documentId, activeVersionNum)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDownload = async () => {
    if (!selectedDoc) return
    setError(null)
    try {
      const blob = await props.api.fetchDocumentContentBlob(selectedDoc.id, activeVersionNum)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = selectedDoc.filename
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }

  const handleDelete = async () => {
    if (!selectedDoc) return
    setBusy(true)
    setError(null)
    try {
      await props.api.deleteDocument(selectedDoc.id)
      setSelectedDoc(null)
      setPreviewData(null)
      setVersions([])
      setExtractions([])
      props.onSelectDocument?.(undefined)
      await loadList()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const renderPreview = () => {
    if (!previewData) return null
    const preview = previewData.preview
    const kind = String(preview.kind ?? 'text')

    if (kind === 'csv') {
      const headers = Array.isArray(preview.headers) ? (preview.headers as string[]) : []
      const rows = Array.isArray(preview.rows) ? (preview.rows as string[][]) : []
      return (
        <div className="overflow-x-auto rounded-[6px] border" style={{ borderColor: 'var(--border)' }}>
          <table className="w-full text-xs border-collapse" aria-label="CSV preview table">
            {headers.length > 0 && (
              <thead>
                <tr style={{ backgroundColor: 'var(--surface-2)' }}>
                  {headers.map((h, i) => (
                    <th key={i} className="text-left px-2.5 py-1.5 border-b font-semibold" style={{ borderColor: 'var(--border)' }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="border-b" style={{ borderColor: 'var(--border)' }}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 font-mono">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }

    if (kind === 'xlsx') {
      const sheets = Array.isArray(preview.sheets)
        ? (preview.sheets as Array<{ name: string; rows: string[][] }>)
        : []
      return (
        <div className="space-y-3">
          {sheets.map((sheet, idx) => (
            <div key={idx} className="space-y-1">
              <div className="text-xs font-semibold">{sheet.name}</div>
              <div className="overflow-x-auto rounded-[6px] border" style={{ borderColor: 'var(--border)' }}>
                <table className="w-full text-xs border-collapse" aria-label={`Sheet ${sheet.name}`}>
                  <tbody>
                    {sheet.rows.map((row, rIdx) => (
                      <tr key={rIdx} className="border-b" style={{ borderColor: 'var(--border)' }}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-2.5 py-1 font-mono">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )
    }

    if (kind === 'json') {
      return (
        <pre
          className="rounded-[6px] border p-3 text-xs font-mono overflow-x-auto whitespace-pre-wrap"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
        >
          {String(preview.formatted ?? previewData.version.extractedText)}
        </pre>
      )
    }

    if (kind === 'image') {
      const w = preview.width as number | null
      const h = preview.height as number | null
      return (
        <div className="space-y-2">
          <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Format: {String(preview.format ?? 'image')}
            {w && h ? ` · ${w} × ${h} px` : ''}
            {` · ${formatBytes(Number(preview.byteSize ?? previewData.version.byteSize))}`}
          </div>
          {blobUrl && previewData.version.mimeType !== 'image/svg+xml' ? (
            <img
              src={blobUrl}
              alt={previewData.document.filename}
              className="max-h-96 rounded-[6px] border object-contain"
              style={{ borderColor: 'var(--border)' }}
            />
          ) : (
            <pre
              className="rounded-[6px] border p-3 text-xs font-mono whitespace-pre-wrap"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              {previewData.version.extractedText}
            </pre>
          )}
        </div>
      )
    }

    if (kind === 'pdf') {
      return (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-secondary)' }}>
            <span>
              PDF · {String(preview.pageCount ?? 1)} page(s)
              {preview.title ? ` · ${String(preview.title)}` : ''}
            </span>
            {blobUrl && (
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => setPdfViewMode('extracted')}
                  className="px-2 py-0.5 rounded border cursor-pointer"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: pdfViewMode === 'extracted' ? 'var(--surface-2)' : 'transparent'
                  }}
                >
                  Extracted text
                </button>
                <button
                  type="button"
                  onClick={() => setPdfViewMode('object')}
                  className="px-2 py-0.5 rounded border cursor-pointer"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: pdfViewMode === 'object' ? 'var(--surface-2)' : 'transparent'
                  }}
                >
                  PDF object
                </button>
              </div>
            )}
          </div>
          {pdfViewMode === 'object' && blobUrl ? (
            <object
              data={blobUrl}
              type="application/pdf"
              aria-label="PDF document preview"
              className="w-full h-96 rounded-[6px] border"
              style={{ borderColor: 'var(--border)' }}
            >
              <p className="text-xs p-3">PDF inline view unavailable. Switch to Extracted text or Download.</p>
            </object>
          ) : (
            <pre
              className="rounded-[6px] border p-3 text-xs font-mono whitespace-pre-wrap max-h-96 overflow-y-auto"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              {String(preview.text || previewData.version.extractedText || '(No extractable text)')}
            </pre>
          )}
        </div>
      )
    }

    if (kind === 'pptx') {
      const slides = Array.isArray(preview.slides)
        ? (preview.slides as Array<{ slideNumber: number; lines: string[] }>)
        : []
      return (
        <div className="space-y-2">
          {slides.map((slide) => (
            <div
              key={slide.slideNumber}
              className="rounded-[6px] border p-3 space-y-1"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <div className="text-xs font-semibold">Slide {slide.slideNumber}</div>
              {slide.lines.map((line, i) => (
                <p key={i} className="text-xs">
                  {line}
                </p>
              ))}
            </div>
          ))}
        </div>
      )
    }

    return (
      <pre
        className="rounded-[6px] border p-3 text-xs font-mono whitespace-pre-wrap max-h-96 overflow-y-auto"
        style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
      >
        {String(preview.text ?? previewData.version.extractedText)}
      </pre>
    )
  }

  return (
    <div className="w-full p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Documents &amp; Files</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            Unified library for Plans, Handoffs, Research Reports, and versioned file uploads.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Sort documents"
            value={docSort}
            onChange={(e) => setDocSort(e.target.value as 'newest' | 'title' | 'category')}
            className="rounded-[6px] border px-2 py-1.5 text-xs"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <option value="newest">Sort: Newest</option>
            <option value="title">Sort: Title A–Z</option>
            <option value="category">Sort: Category</option>
          </select>
          <button
            type="button"
            onClick={() => setUploadOpen((v) => !v)}
            className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            {uploadOpen ? 'Close upload' : 'Upload document'}
          </button>
        </div>
      </div>

      {/* Category Filter Tabs (All, Plans, Handoffs, Research, Uploads / Files) */}
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ['all', `All (${documents.length + workspaceDocs.length})`],
            ['plans', `Plans (${workspaceDocs.filter((n) => n.meta?.docCategory === 'plans' || n.key.startsWith('plans/')).length})`],
            ['handoffs', `Handoffs (${workspaceDocs.filter((n) => n.type === 'handoff' || n.meta?.docCategory === 'handoffs' || n.key.startsWith('handoffs/')).length})`],
            ['research', `Research (${workspaceDocs.filter((n) => n.meta?.docCategory === 'research' || n.key.startsWith('research/')).length})`],
            ['files', `Uploaded Files (${documents.length})`]
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setDocCategoryTab(id)}
            className="px-3 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
            style={{
              backgroundColor: docCategoryTab === id ? 'var(--accent)' : 'var(--surface-1)',
              borderColor: docCategoryTab === id ? 'var(--accent)' : 'var(--border)',
              color: docCategoryTab === id ? '#fff' : 'var(--text-secondary)'
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {docCategoryTab !== 'files' && (() => {
        const catFor = (n: NodeEnvelope): 'plans' | 'handoffs' | 'research' => {
          if (n.type === 'handoff' || n.meta?.docCategory === 'handoffs' || n.key.startsWith('handoffs/')) return 'handoffs'
          if (n.meta?.docCategory === 'research' || n.key.startsWith('research/')) return 'research'
          return 'plans'
        }
        const visible = workspaceDocs
          .filter((n) => docCategoryTab === 'all' || catFor(n) === docCategoryTab)
          .sort((a, b) => {
            if (docSort === 'title') return (a.title || a.key).localeCompare(b.title || b.key)
            if (docSort === 'category') return catFor(a).localeCompare(catFor(b))
            return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
          })
        if (visible.length === 0) return null
        return (
          <div
            className="rounded-[10px] border p-4 space-y-2.5"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
              Structured Plans, Handoffs &amp; Research ({visible.length})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
              {visible.map((item) => {
                const cat = catFor(item)
                return (
                  <div
                    key={item.id}
                    draggable
                    onDragStart={(ev) =>
                      setOpenDkgDragData(ev, {
                        sourceKind: 'document',
                        id: item.id,
                        title: item.title || item.key,
                        body: item.body || '',
                        docCategory: cat
                      })
                    }
                    className="rounded-[8px] border p-3 space-y-1.5 text-xs cursor-grab active:cursor-grabbing flex flex-col justify-between"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="px-1.5 py-0.5 rounded text-[10px] uppercase font-semibold"
                          style={{ backgroundColor: 'var(--surface-1)', color: 'var(--accent)' }}
                        >
                          {cat}
                        </span>
                        <span className="text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                          {new Date(item.updatedAt).toLocaleDateString()}
                        </span>
                      </div>
                      <div className="font-semibold line-clamp-2">{item.title || item.key}</div>
                      {item.body && (
                        <div className="text-[11px] line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                          {item.body.replace(/^#+\s*/gm, '')}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t" style={{ borderColor: 'var(--border)' }}>
                      <div className="flex items-center gap-2.5">
                        <button
                          type="button"
                          onClick={() => setPreviewWorkspaceDoc(item)}
                          className="text-xs font-medium underline cursor-pointer"
                          style={{ color: 'var(--accent)' }}
                        >
                          Read / Open
                        </button>
                        {item.type === 'page' && (
                          <button
                            type="button"
                            onClick={() => props.onOpenNode(item)}
                            className="text-[11px] underline cursor-pointer"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            Edit in Wiki
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await props.api.deleteNode(item.id, item.version)
                            setNotice(`Deleted "${item.title}".`)
                            await loadList()
                            await props.onPromoted()
                          } catch (err) {
                            setError(formatErrorSentence(err))
                          }
                        }}
                        className="text-[11px] cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
            {previewWorkspaceDoc && (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center p-4"
                style={{ backgroundColor: 'rgba(0,0,0,0.55)' }}
                onClick={() => setPreviewWorkspaceDoc(null)}
              >
                <div
                  role="dialog"
                  aria-modal="true"
                  onClick={(e) => e.stopPropagation()}
                  className="w-full max-w-2xl max-h-[82vh] rounded-[12px] border p-5 space-y-3 shadow-2xl flex flex-col overflow-hidden"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--accent)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3 shrink-0" style={{ borderColor: 'var(--border)' }}>
                    <div className="min-w-0">
                      <div className="text-base font-semibold truncate">{previewWorkspaceDoc.title || previewWorkspaceDoc.key}</div>
                      <div className="text-[11px] font-mono" style={{ color: 'var(--text-disabled)' }}>
                        {previewWorkspaceDoc.type} · {previewWorkspaceDoc.status} · Updated {new Date(previewWorkspaceDoc.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const doc = previewWorkspaceDoc
                          setPreviewWorkspaceDoc(null)
                          props.onOpenNode(doc)
                        }}
                        className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        {previewWorkspaceDoc.type === 'handoff' ? 'Open in Inbox & Thread' : 'Edit in Wiki'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewWorkspaceDoc(null)}
                        className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                  <div className="text-xs whitespace-pre-wrap leading-relaxed overflow-y-auto flex-1 pr-1">
                    {(previewWorkspaceDoc.body || '(No body text recorded for this item.)')
                      .replace(/^#{1,3}\s+/gm, '')
                      .replace(/\*\*([^*]+)\*\*/g, '$1')}
                  </div>
                  {Array.isArray(previewWorkspaceDoc.meta?.blockers) && (previewWorkspaceDoc.meta.blockers as string[]).length > 0 && (
                    <div className="text-xs pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                      <strong style={{ color: 'var(--warning)' }}>Blockers:</strong>{' '}
                      {(previewWorkspaceDoc.meta.blockers as string[]).join(' · ')}
                    </div>
                  )}
                  {Array.isArray(previewWorkspaceDoc.meta?.nextSteps) && (previewWorkspaceDoc.meta.nextSteps as string[]).length > 0 && (
                    <div className="text-xs">
                      <strong style={{ color: 'var(--success)' }}>Next steps:</strong>{' '}
                      {(previewWorkspaceDoc.meta.nextSteps as string[]).join(' · ')}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )
      })()}

      {error && (
        <div
          role="alert"
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
        >
          {error}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="rounded-[6px] border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--accent)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-2)' }}
        >
          {notice}
        </div>
      )}

      {uploadOpen && (
        <form
          onSubmit={(e) => void handleUpload(e)}
          aria-label="Upload document form"
          className="rounded-[10px] border p-4 space-y-3"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label htmlFor="doc-file-input" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                File
              </label>
              <input
                id="doc-file-input"
                type="file"
                onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                className="w-full text-xs"
              />
            </div>
            <div>
              <label htmlFor="doc-folder-input" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                Folder path
              </label>
              <input
                id="doc-folder-input"
                type="text"
                value={uploadFolder}
                onChange={(e) => setUploadFolder(e.target.value)}
                placeholder="/specs"
                className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div>
              <label htmlFor="doc-module-select" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                Module scope
              </label>
              <select
                id="doc-module-select"
                value={uploadModuleId}
                onChange={(e) => setUploadModuleId(e.target.value)}
                className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="">Workspace-wide</option>
                {props.modules.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="doc-title-input" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                Title (optional)
              </label>
              <input
                id="doc-title-input"
                type="text"
                value={uploadTitle}
                onChange={(e) => setUploadTitle(e.target.value)}
                placeholder="Architecture Spec"
                className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
          </div>

          {!uploadFile && (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label htmlFor="doc-filename-input" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Filename (for text upload)
                </label>
                <input
                  id="doc-filename-input"
                  type="text"
                  value={uploadFilename}
                  onChange={(e) => setUploadFilename(e.target.value)}
                  placeholder="notes.md"
                  className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>
              <div className="md:col-span-3">
                <label htmlFor="doc-text-input" className="block text-xs mb-1" style={{ color: 'var(--text-secondary)' }}>
                  Or paste text / Markdown / CSV / JSON
                </label>
                <textarea
                  id="doc-text-input"
                  rows={3}
                  value={uploadText}
                  onChange={(e) => setUploadText(e.target.value)}
                  placeholder="# Document content..."
                  className="w-full rounded-[6px] border px-2.5 py-1.5 text-xs font-mono"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="submit"
              disabled={busy}
              className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {busy ? 'Uploading…' : 'Upload & index'}
            </button>
          </div>
        </form>
      )}

      {/* Search bar */}
      <form
        onSubmit={(e) => void handleSearch(e)}
        className="flex flex-wrap items-center gap-2 rounded-[10px] border p-3"
        style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
      >
        <input
          type="text"
          aria-label="Search documents"
          value={searchQuery}
          onChange={(e) => {
            setSearchQuery(e.target.value)
            if (!e.target.value.trim()) setSearchHits(null)
          }}
          placeholder="Search indexed document chunks (FTS + semantic)…"
          className="flex-1 min-w-[200px] rounded-[6px] border px-3 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
        <select
          aria-label="Search mode"
          value={searchMode}
          onChange={(e) => setSearchMode(e.target.value as 'hybrid' | 'fts' | 'semantic')}
          className="rounded-[6px] border px-2 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          <option value="hybrid">Hybrid (FTS + Semantic)</option>
          <option value="fts">Full-text (FTS)</option>
          <option value="semantic">Semantic cosine</option>
        </select>
        <select
          aria-label="Filter by module"
          value={filterModuleId}
          onChange={(e) => setFilterModuleId(e.target.value)}
          className="rounded-[6px] border px-2 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          <option value="">All readable modules</option>
          {props.modules.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={busy}
          className="px-3 py-1.5 rounded-[6px] border text-xs font-medium cursor-pointer"
          style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-2)' }}
        >
          Search
        </button>
      </form>

      {searchHits && (
        <section
          aria-label="Document search results"
          className="rounded-[10px] border p-4 space-y-2"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
              Search results ({searchHits.length})
            </h2>
            <button
              type="button"
              onClick={() => setSearchHits(null)}
              className="text-xs cursor-pointer"
              style={{ color: 'var(--accent)' }}
            >
              Clear
            </button>
          </div>
          {searchHits.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              No matching document chunks in your accessible scope.
            </p>
          ) : (
            <ul className="space-y-2">
              {searchHits.map((hit) => (
                <li
                  key={hit.chunkId}
                  className="rounded-[6px] border p-2.5 flex items-start justify-between gap-3"
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                >
                  <div className="min-w-0 space-y-1">
                    <button
                      type="button"
                      onClick={() => {
                        props.onSelectDocument?.(hit.documentId)
                        void loadDocumentDetail(hit.documentId)
                      }}
                      className="text-xs font-semibold cursor-pointer text-left"
                      style={{ color: 'var(--accent)' }}
                    >
                      {hit.documentTitle} ({hit.filename})
                    </button>
                    <p className="text-xs line-clamp-2" style={{ color: 'var(--text-primary)' }}>
                      {hit.content}
                    </p>
                  </div>
                  <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                    score {hit.score.toFixed(2)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left: Folders + document list */}
        <aside className="lg:col-span-4 space-y-3">
          <div
            className="rounded-[10px] border p-3 space-y-2"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
              Folders
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedFolder('')}
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{
                  borderColor: 'var(--border)',
                  backgroundColor: selectedFolder === '' ? 'var(--surface-2)' : 'transparent'
                }}
              >
                All
              </button>
              {folders.map((folder) => (
                <button
                  key={folder}
                  type="button"
                  onClick={() => setSelectedFolder(folder)}
                  className="px-2 py-1 rounded-[6px] border text-xs font-mono cursor-pointer"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: selectedFolder === folder ? 'var(--surface-2)' : 'transparent'
                  }}
                >
                  {folder}
                </button>
              ))}
            </div>
          </div>

          <div
            className="rounded-[10px] border p-3 space-y-2"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                Files ({documents.length})
              </span>
              {loading && (
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  Loading…
                </span>
              )}
            </div>

            {documents.length === 0 ? (
              <p className="text-xs py-4 text-center" style={{ color: 'var(--text-secondary)' }}>
                No documents uploaded in this folder or module yet.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {documents.map((doc) => {
                  const active = selectedDoc?.id === doc.id
                  const modName = doc.moduleId ? moduleNameById.get(doc.moduleId) : null
                  return (
                    <li key={doc.id}>
                      <button
                        type="button"
                        onClick={() => {
                          props.onSelectDocument?.(doc.id)
                          void loadDocumentDetail(doc.id)
                        }}
                        className="w-full text-left rounded-[6px] border px-2.5 py-2 space-y-1 cursor-pointer"
                        style={{
                          borderColor: active ? 'var(--accent)' : 'var(--border)',
                          backgroundColor: active ? 'var(--surface-2)' : 'transparent'
                        }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium truncate">{doc.title}</span>
                          <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--text-secondary)' }}>
                            v{doc.currentVersion}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          <span className="truncate font-mono">
                            {doc.folderPath === '/' ? '' : doc.folderPath}/{doc.filename}
                          </span>
                          <span>{formatBytes(doc.currentByteSize)}</span>
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px]" style={{ color: 'var(--text-disabled)' }}>
                          <span>{doc.mimeType}</span>
                          {modName && <span>· {modName}</span>}
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </aside>

        {/* Right: Selected document preview, versions, extraction staging */}
        <section className="lg:col-span-8 space-y-4">
          {!selectedDoc ? (
            <div
              className="rounded-[10px] border p-8 text-center text-xs"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              Select a document from the list to inspect its versions, preview contents, or stage an extraction for review.
            </div>
          ) : (
            <>
              <div
                className="rounded-[10px] border p-4 space-y-3"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold">{selectedDoc.title}</h2>
                    <div className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                      {selectedDoc.folderPath} · {selectedDoc.filename} · {selectedDoc.mimeType} · v{selectedDoc.currentVersion}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleDownload()}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-2)' }}
                    >
                      Download
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete()}
                      className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {/* Untrusted-content safety banner */}
                <div
                  className="rounded-[6px] border px-3 py-1.5 text-[11px]"
                  style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-2)', color: 'var(--text-secondary)' }}
                >
                  Untrusted uploaded file content is isolated from agent instructions and DKG Shared Working Memory until a human approves an extraction.
                </div>

                {/* Version selector */}
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>Versions:</span>
                  {versions.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => void loadDocumentDetail(selectedDoc.id, v.versionNumber)}
                      className="px-2 py-0.5 rounded-[6px] border font-mono cursor-pointer"
                      style={{
                        borderColor: activeVersionNum === v.versionNumber ? 'var(--accent)' : 'var(--border)',
                        backgroundColor: activeVersionNum === v.versionNumber ? 'var(--surface-2)' : 'transparent'
                      }}
                    >
                      v{v.versionNumber} ({formatBytes(v.byteSize)})
                    </button>
                  ))}
                </div>

                {/* Preview */}
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold">In-app preview</div>
                  {renderPreview()}
                </div>

                {/* Upload new version */}
                <form
                  onSubmit={(e) => void handleUploadVersion(e)}
                  aria-label="Upload new version form"
                  className="border-t pt-3 flex flex-wrap items-center gap-2"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <input
                    type="file"
                    aria-label="New version file"
                    onChange={(e) => setNewVersionFile(e.target.files?.[0] ?? null)}
                    className="text-xs"
                  />
                  {!newVersionFile && (
                    <input
                      type="text"
                      aria-label="New version text"
                      value={newVersionText}
                      onChange={(e) => setNewVersionText(e.target.value)}
                      placeholder="Or paste updated text for next version…"
                      className="flex-1 min-w-[180px] rounded-[6px] border px-2.5 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                  )}
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                    style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--surface-2)' }}
                  >
                    Upload new version
                  </button>
                </form>
              </div>

              {/* Human-gated extraction staging & approval */}
              <div
                className="rounded-[10px] border p-4 space-y-3"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">Extraction & Human Approval</h3>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      Stage extracted text as a reviewable proposal before promoting to a workspace node / SWM.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Extraction target type"
                      value={targetType}
                      onChange={(e) => setTargetType(e.target.value as 'page' | 'note')}
                      className="rounded-[6px] border px-2 py-1 text-xs"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    >
                      <option value="page">Promote as Page</option>
                      <option value="note">Promote as Note</option>
                    </select>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleStageExtraction()}
                      className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      Stage extraction
                    </button>
                  </div>
                </div>

                <label className="inline-flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={publishToArchive}
                    onChange={(e) => setPublishToArchive(e.target.checked)}
                  />
                  Also publish promoted node to DKG Archive on approval
                </label>

                {extractions.length === 0 ? (
                  <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    No staged extractions yet.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {extractions.map((ext) => (
                      <li
                        key={ext.id}
                        className="rounded-[6px] border p-3 space-y-2"
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-xs font-semibold">
                            {ext.proposedTitle}{' '}
                            <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                              (v{ext.versionNumber} · {ext.targetType} · {ext.status})
                            </span>
                          </div>
                          <span className="text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                            trust: {ext.trust}
                          </span>
                        </div>
                        <pre className="text-[11px] font-mono whitespace-pre-wrap max-h-36 overflow-y-auto">
                          {ext.framedContent}
                        </pre>
                        {ext.status === 'pending' ? (
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleApproveExtraction(ext)}
                              className="px-2.5 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer"
                              style={{ backgroundColor: 'var(--accent)' }}
                            >
                              {props.principalKind === 'human' ? 'Approve & Promote' : 'Approve & Promote (Human only)'}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleRejectExtraction(ext)}
                              className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                              style={{ borderColor: 'var(--border-strong)' }}
                            >
                              Reject
                            </button>
                          </div>
                        ) : (
                          <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                            Status: <strong>{ext.status}</strong>
                            {ext.promotedNodeId ? ` · Promoted node: ${ext.promotedNodeId}` : ''}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
