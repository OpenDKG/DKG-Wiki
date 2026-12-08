// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from 'react'
import {
  formatErrorSentence,
  type ApiClient,
  type GithubConnectionDto,
  type GithubFilesResponseDto
} from '../api/client'

interface GithubRepoBrowserCardProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  defaultRepo?: string
  onImported?: () => Promise<void>
}

export function GithubRepoBrowserCard(props: GithubRepoBrowserCardProps) {
  const [conn, setConn] = useState<GithubConnectionDto | null>(null)
  const [repo, setRepo] = useState(props.defaultRepo || 'OpenDKG/DKG-Wiki')
  const [branch, setBranch] = useState('main')
  const [currentPath, setCurrentPath] = useState('')
  const [listing, setListing] = useState<Extract<GithubFilesResponseDto, { kind: 'dir' }> | null>(null)
  const [openFile, setOpenFile] = useState<Extract<GithubFilesResponseDto, { kind: 'file' }> | null>(null)
  const [editContent, setEditContent] = useState('')
  const [commitMsg, setCommitMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (props.defaultRepo) setRepo(props.defaultRepo)
  }, [props.defaultRepo])

  useEffect(() => {
    if (typeof props.api.getGithubConnection !== 'function') return
    void props.api
      .getGithubConnection()
      .then(setConn)
      .catch(() => undefined)
  }, [props.api])

  const browsePath = async (targetPath: string) => {
    if (!repo.trim() || typeof props.api.getGithubRepoPath !== 'function') return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.getGithubRepoPath(repo.trim(), targetPath, branch.trim())
      if (res.kind === 'dir') {
        setListing(res)
        setCurrentPath(res.path)
        setOpenFile(null)
      } else {
        setOpenFile(res)
        setEditContent(res.content)
        setCommitMsg(`docs: update ${res.path}`)
      }
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleImportToWiki = async () => {
    if (!openFile || !props.projectId) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.importGithubFileToWiki({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        repo: openFile.repo,
        path: openFile.path,
        branch: branch.trim() || 'main',
        sha: openFile.sha,
        content: editContent
      })
      setNotice(
        `${res.updated ? 'Updated' : 'Imported'} "${openFile.path}" in Docs Tree (${res.node.key}). Humans and AI agents can now analyze and edit it in Wiki.`
      )
      await props.onImported?.()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handlePushToGithub = async () => {
    if (!openFile) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await props.api.pushGithubFile({
        workspaceId: props.workspaceId,
        repo: openFile.repo,
        path: openFile.path,
        branch: branch.trim() || 'main',
        sha: openFile.sha,
        message: commitMsg.trim() || `docs: update ${openFile.path}`,
        content: editContent
      })
      if (res.newFileSha) {
        setOpenFile((prev) => (prev ? { ...prev, sha: res.newFileSha!, content: editContent } : prev))
      }
      setNotice(
        `Pushed commit ${res.commitSha ? res.commitSha.slice(0, 7) : ''} to ${openFile.repo} (${branch}).`
      )
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const updateAgentMode = async (mode: 'read_stage' | 'branch_pr' | 'direct_push') => {
    if (typeof props.api.setAgentGithubMode !== 'function') return
    setBusy(true)
    setError(null)
    try {
      const updated = await props.api.setAgentGithubMode(mode)
      setConn((prev) => ({ ...(prev ?? updated), ...updated }))
      setNotice(`Agent GitHub Mode set to "${mode.replace('_', ' ')}".`)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const parentPath = currentPath.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : ''

  return (
    <div
      className="rounded-[10px] border p-4 space-y-3"
      style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Repository Document Browser &amp; Push</h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Open any GitHub file directly in Wiki for reading, AI agent analysis, or human-gated push back to the repository.
          </p>
        </div>
        {conn && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="px-2 py-0.5 rounded-full border text-[11px] font-medium"
              style={{
                borderColor: conn.authenticated ? 'var(--success)' : 'var(--border)',
                color: conn.authenticated ? 'var(--success)' : 'var(--text-secondary)'
              }}
            >
              {conn.authenticated
                ? `Connected (${conn.mode}${conn.login ? ` · @${conn.login}` : ''})`
                : 'Public Read-Only'}
            </span>
            <div className="flex items-center gap-1 text-[10px]" title="Control how AI agents connected via MCP may push to GitHub under your account">
              {(
                [
                  ['read_stage', 'Read & Stage', 'Default safe mode: agents read repos & stage edits in Wiki; humans click Push.'],
                  ['branch_pr', 'Agent PR', 'Agents create a feature branch (agent/...) and open a Pull Request for your review.'],
                  ['direct_push', 'Direct Push', 'Trusted local solo mode: agents may push commits directly under your GitHub login.']
                ] as const
              ).map(([m, lbl, tip]) => {
                const active = (conn.agentGithubMode ?? 'read_stage') === m
                return (
                  <button
                    key={m}
                    type="button"
                    disabled={busy}
                    title={tip}
                    onClick={() => void updateAgentMode(m)}
                    className="px-1.5 py-0.5 rounded border cursor-pointer"
                    style={{
                      backgroundColor: active ? 'var(--accent)' : 'var(--surface-2)',
                      borderColor: active ? 'var(--accent)' : 'var(--border)',
                      color: active ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    {lbl}
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder="owner/repo (e.g. OpenDKG/DKG-Wiki)"
          aria-label="GitHub repository"
          className="flex-1 min-w-[200px] rounded-[6px] border px-2.5 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
        <input
          type="text"
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder="Branch (main)"
          aria-label="GitHub branch"
          className="w-28 rounded-[6px] border px-2.5 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        />
        <button
          type="button"
          disabled={busy || !repo.trim()}
          onClick={() => void browsePath('')}
          className="px-3 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          {busy ? 'Loading…' : 'Browse Files'}
        </button>
      </div>

      {error && <div className="text-xs" style={{ color: 'var(--danger)' }}>{error}</div>}
      {notice && <div className="text-xs" style={{ color: 'var(--success)' }}>{notice}</div>}

      {listing && (
        <div className="rounded-[8px] border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
          <div
            className="px-3 py-1.5 border-b flex items-center justify-between text-[11px] font-mono"
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <span>
              {listing.repo}/{currentPath}
            </span>
            {currentPath && (
              <button
                type="button"
                onClick={() => void browsePath(parentPath)}
                className="underline cursor-pointer"
                style={{ color: 'var(--accent)' }}
              >
                ↑ Up
              </button>
            )}
          </div>
          <div className="max-h-56 overflow-y-auto divide-y" style={{ borderColor: 'var(--border)' }}>
            {listing.entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => void browsePath(entry.path)}
                className="w-full text-left px-3 py-1.5 text-xs flex items-center justify-between gap-2 cursor-pointer hover:opacity-80"
                style={{ backgroundColor: 'var(--surface-1)', color: 'var(--text-primary)' }}
              >
                <span className="truncate">
                  {entry.type === 'dir' ? '📁 ' : '📄 '}
                  {entry.name}
                </span>
                {entry.type === 'file' && (
                  <span className="text-[10px] font-mono shrink-0" style={{ color: 'var(--text-disabled)' }}>
                    {entry.size} B
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {openFile && (
        <div className="rounded-[8px] border p-3 space-y-2.5" style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-mono font-semibold truncate">
              {openFile.repo} / {openFile.path}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy || !props.projectId}
                onClick={() => void handleImportToWiki()}
                className="px-2.5 py-1 rounded-[6px] border text-xs font-medium cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--surface-1)' }}
              >
                Import to Wiki Page
              </button>
              <button
                type="button"
                onClick={() => setOpenFile(null)}
                className="px-2 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Close
              </button>
            </div>
          </div>

          <textarea
            value={editContent}
            onChange={(e) => setEditContent(e.target.value)}
            rows={12}
            aria-label="GitHub document editor"
            className="w-full rounded-[6px] border p-2.5 text-xs font-mono leading-relaxed"
            style={{ backgroundColor: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              placeholder="Commit message…"
              aria-label="GitHub commit message"
              className="flex-1 min-w-[200px] rounded-[6px] border px-2.5 py-1 text-xs"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
            <button
              type="button"
              disabled={busy || !conn?.canPush}
              title={
                conn?.canPush
                  ? 'Push this edited file directly as a commit to GitHub'
                  : 'Sign in with `gh auth login` (as a human principal) to enable pushing commits to GitHub'
              }
              onClick={() => void handlePushToGithub()}
              className="px-3 py-1 rounded-[6px] text-xs font-medium text-white cursor-pointer disabled:opacity-45"
              style={{ backgroundColor: 'var(--success)' }}
            >
              Push Commit to GitHub
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
