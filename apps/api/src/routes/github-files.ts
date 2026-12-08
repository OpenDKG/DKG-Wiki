// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { NodeStore, PrincipalRow } from '@opendkg/db'
import type { Action } from '@opendkg/identity'

const execFileAsync = promisify(execFile)

export type AgentGithubMode = 'read_stage' | 'branch_pr' | 'direct_push'

export interface GithubAgentPolicyState {
  mode: AgentGithubMode
}

export interface GithubFileRouteContext {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly url: URL
  readonly segments: readonly string[]
  readonly principal: PrincipalRow | null
  readonly store: NodeStore
  readonly agentPolicy?: GithubAgentPolicyState
  readonly fetchFn?: typeof fetch
  readonly denied: (action: Action, workspaceId: string, moduleId?: string | null) => Promise<boolean>
  readonly sendJson: (response: ServerResponse, status: number, body: unknown) => void
  readonly sendProblem: (
    response: ServerResponse,
    status: number,
    code: string,
    title: string,
    detail?: string
  ) => void
  readonly readJsonBody: (request: IncomingMessage) => Promise<unknown>
}

interface ResolvedGithubAuth {
  token: string | null
  mode: 'env-token' | 'gh-cli' | 'public-only'
}

let cachedGhCliToken: { token: string | null; checkedAt: number } | null = null

async function resolveGithubAuth(): Promise<ResolvedGithubAuth> {
  const envTok = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  if (envTok) return { token: envTok, mode: 'env-token' }

  const now = Date.now()
  if (cachedGhCliToken && now - cachedGhCliToken.checkedAt < 60_000) {
    return {
      token: cachedGhCliToken.token,
      mode: cachedGhCliToken.token ? 'gh-cli' : 'public-only'
    }
  }

  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
      timeout: 3000,
      windowsHide: true
    })
    const tok = stdout.trim()
    cachedGhCliToken = { token: tok || null, checkedAt: now }
    return { token: tok || null, mode: tok ? 'gh-cli' : 'public-only' }
  } catch {
    cachedGhCliToken = { token: null, checkedAt: now }
    return { token: null, mode: 'public-only' }
  }
}

function ghHeaders(token: string | null): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'OpenDKG-Workspace/1.0',
    'x-github-api-version': '2022-11-28'
  }
  if (token) h['authorization'] = `Bearer ${token}`
  return h
}

function parseRepoFullName(raw: string): { owner: string; repo: string } | null {
  const clean = raw.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
  const parts = clean.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null
  return { owner, repo }
}

function sanitizeRepoPath(raw: string): string {
  const clean = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (clean.includes('..')) throw new Error('invalid_path')
  return clean
}

function asObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('body_must_be_object')
  }
  return body as Record<string, unknown>
}

export async function handleGithubFileRoutes(ctx: GithubFileRouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, store, sendJson, sendProblem } = ctx
  if (segments[0] !== 'api' || segments[1] !== 'v1' || segments[2] !== 'github') return false

  const isConnection = segments.length === 4 && segments[3] === 'connection' && request.method === 'GET'
  const isConnectionPatch = segments.length === 4 && segments[3] === 'connection' && request.method === 'PATCH'
  const isFilesGet = segments.length === 4 && segments[3] === 'files' && request.method === 'GET'
  const isFilesImport =
    segments.length === 5 && segments[3] === 'files' && segments[4] === 'import' && request.method === 'POST'
  const isFilesPush =
    segments.length === 5 && segments[3] === 'files' && segments[4] === 'push' && request.method === 'POST'

  if (!isConnection && !isConnectionPatch && !isFilesGet && !isFilesImport && !isFilesPush) return false

  if (!principal) {
    sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
    return true
  }

  const fetchImpl = ctx.fetchFn ?? fetch
  const auth = await resolveGithubAuth()
  const policy: GithubAgentPolicyState = ctx.agentPolicy ?? { mode: 'read_stage' }

  // PATCH /api/v1/github/connection (Human-only opt-in for Agent GitHub Mode)
  if (isConnectionPatch) {
    if (principal.kind !== 'human') {
      sendProblem(response, 403, 'human_approval_required', 'Only a human may change Agent GitHub Mode')
      return true
    }
    const body = asObject(await ctx.readJsonBody(request))
    if (body.agentGithubMode === 'read_stage' || body.agentGithubMode === 'branch_pr' || body.agentGithubMode === 'direct_push') {
      policy.mode = body.agentGithubMode
    }
    sendJson(response, 200, {
      authenticated: Boolean(auth.token),
      mode: auth.mode,
      agentGithubMode: policy.mode,
      canPush: Boolean(auth.token)
    })
    return true
  }

  // GET /api/v1/github/connection
  if (isConnection) {
    let login: string | null = null
    if (auth.token) {
      try {
        const res = await fetchImpl('https://api.github.com/user', {
          method: 'GET',
          headers: ghHeaders(auth.token)
        })
        if (res.ok) {
          const data = (await res.json()) as { login?: unknown }
          if (typeof data.login === 'string') login = data.login
        }
      } catch {
        // Offline or rate-limited
      }
    }
    sendJson(response, 200, {
      authenticated: Boolean(auth.token),
      mode: auth.mode,
      agentGithubMode: policy.mode,
      canPush: Boolean(auth.token) && (principal.kind === 'human' || policy.mode !== 'read_stage'),
      login
    })
    return true
  }

  // GET /api/v1/github/files?repo=owner/name&path=&ref=
  if (isFilesGet) {
    const repoRaw = url.searchParams.get('repo') ?? ''
    const parsed = parseRepoFullName(repoRaw)
    if (!parsed) {
      sendProblem(response, 400, 'invalid_repo', 'repo must be in owner/name format')
      return true
    }
    let cleanPath = ''
    try {
      cleanPath = sanitizeRepoPath(url.searchParams.get('path') ?? '')
    } catch {
      sendProblem(response, 400, 'invalid_path', 'path must not contain ".."')
      return true
    }
    const ref = (url.searchParams.get('ref') ?? '').trim()
    const encodedPath = cleanPath ? `/${cleanPath.split('/').map(encodeURIComponent).join('/')}` : ''
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const targetUrl = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents${encodedPath}${refQuery}`

    const res = await fetchImpl(targetUrl, {
      method: 'GET',
      headers: ghHeaders(auth.token)
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      sendProblem(
        response,
        res.status === 404 ? 404 : 502,
        'github_fetch_failed',
        `GitHub returned HTTP ${res.status}`,
        detail.slice(0, 180)
      )
      return true
    }

    const payload = (await res.json()) as unknown
    if (Array.isArray(payload)) {
      const entries = payload
        .map((item) => {
          const rec = item as Record<string, unknown>
          return {
            name: String(rec.name ?? ''),
            path: String(rec.path ?? ''),
            type: rec.type === 'dir' ? 'dir' : 'file',
            size: typeof rec.size === 'number' ? rec.size : 0,
            sha: String(rec.sha ?? ''),
            htmlUrl: typeof rec.html_url === 'string' ? rec.html_url : undefined
          }
        })
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
      sendJson(response, 200, {
        kind: 'dir',
        repo: `${parsed.owner}/${parsed.repo}`,
        path: cleanPath,
        ref: ref || null,
        entries
      })
      return true
    }

    const fileRec = payload as Record<string, unknown>
    const rawContent = typeof fileRec.content === 'string' ? fileRec.content : ''
    const encoding = typeof fileRec.encoding === 'string' ? fileRec.encoding : ''
    const content =
      encoding === 'base64' ? Buffer.from(rawContent.replace(/\n/g, ''), 'base64').toString('utf8') : rawContent

    sendJson(response, 200, {
      kind: 'file',
      repo: `${parsed.owner}/${parsed.repo}`,
      name: String(fileRec.name ?? cleanPath.split('/').pop() ?? ''),
      path: String(fileRec.path ?? cleanPath),
      sha: String(fileRec.sha ?? ''),
      size: typeof fileRec.size === 'number' ? fileRec.size : content.length,
      htmlUrl: typeof fileRec.html_url === 'string' ? fileRec.html_url : undefined,
      content
    })
    return true
  }

  // POST /api/v1/github/files/import (Import GitHub file into Wiki Page so humans & AI agents can read/analyze/edit)
  if (isFilesImport) {
    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const projectId = typeof body.projectId === 'string' ? body.projectId : ''
    const moduleId = typeof body.moduleId === 'string' ? body.moduleId : null
    const parsed = parseRepoFullName(typeof body.repo === 'string' ? body.repo : '')
    const filePath = sanitizeRepoPath(typeof body.path === 'string' ? body.path : '')
    const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : 'main'
    const sha = typeof body.sha === 'string' ? body.sha : ''
    const content = typeof body.content === 'string' ? body.content : ''

    if (!workspaceId || !projectId || !parsed || !filePath) {
      sendProblem(response, 400, 'invalid_body', 'workspaceId, projectId, repo, and path are required')
      return true
    }
    if (await ctx.denied('write', workspaceId, moduleId)) return true

    const repoFull = `${parsed.owner}/${parsed.repo}`
    const pageKey = `github/${parsed.repo.toLowerCase()}/${filePath.replace(/[^a-zA-Z0-9/_.-]+/g, '-')}`
    const existing = await store.getByKey(workspaceId, 'page', pageKey)
    const githubSource = {
      repo: repoFull,
      path: filePath,
      branch,
      sha,
      importedAt: new Date().toISOString()
    }

    if (existing && existing.deletedAt === null) {
      const updated = await store.update({
        id: existing.id,
        expectedVersion: existing.version,
        authorPrincipalId: principal.id,
        patch: {
          title: `${parsed.repo}: ${filePath}`,
          body: content,
          meta: { ...existing.meta, githubSource }
        }
      })
      sendJson(response, 200, { node: updated, updated: true })
      return true
    }

    const created = await store.create({
      type: 'page',
      workspaceId,
      projectId,
      moduleId,
      key: pageKey,
      title: `${parsed.repo}: ${filePath}`,
      body: content,
      status: 'draft',
      createdBy: principal.id,
      meta: { githubSource }
    })
    sendJson(response, 201, { node: created, updated: false })
    return true
  }

  // POST /api/v1/github/files/push (Human direct push OR Agent opt-in Branch+PR / Direct Push)
  if (isFilesPush) {
    if (principal.kind !== 'human' && policy.mode === 'read_stage') {
      sendProblem(
        response,
        403,
        'human_approval_required',
        'Agent GitHub Mode is set to "Read & Stage Only". Enable "Branch & PR" or "Direct Push" in GitHub tab to allow agents to push.'
      )
      return true
    }
    if (!auth.token) {
      sendProblem(
        response,
        401,
        'github_auth_required',
        'Sign in with `gh auth login` or set GITHUB_TOKEN to push changes to GitHub'
      )
      return true
    }

    const body = asObject(await ctx.readJsonBody(request))
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    const parsed = parseRepoFullName(typeof body.repo === 'string' ? body.repo : '')
    const filePath = sanitizeRepoPath(typeof body.path === 'string' ? body.path : '')
    const baseBranch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : 'main'
    const message = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : `docs: update ${filePath}`
    const content = typeof body.content === 'string' ? body.content : ''
    const sha = typeof body.sha === 'string' && body.sha.trim() ? body.sha.trim() : undefined

    if (!parsed || !filePath) {
      sendProblem(response, 400, 'invalid_body', 'repo and path are required')
      return true
    }
    if (workspaceId && (await ctx.denied('write', workspaceId, null))) return true

    let targetBranch = baseBranch
    let prUrl: string | null = null
    const useBranchPr = principal.kind !== 'human' && policy.mode === 'branch_pr'

    if (useBranchPr) {
      // Create a safe feature branch from baseBranch before committing
      const refRes = await fetchImpl(
        `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
        { method: 'GET', headers: ghHeaders(auth.token) }
      )
      if (!refRes.ok) {
        sendProblem(response, 502, 'github_branch_failed', `Could not resolve base branch ${baseBranch}`)
        return true
      }
      const refData = (await refRes.json()) as { object?: { sha?: string } }
      const baseSha = refData.object?.sha
      if (!baseSha) {
        sendProblem(response, 502, 'github_branch_failed', 'Missing base commit SHA')
        return true
      }
      const slug = filePath.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().slice(0, 24) || 'update'
      targetBranch = `agent/${slug}-${Date.now().toString(36).slice(-4)}`
      const createRefRes = await fetchImpl(
        `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/refs`,
        {
          method: 'POST',
          headers: { ...ghHeaders(auth.token), 'content-type': 'application/json' },
          body: JSON.stringify({ ref: `refs/heads/${targetBranch}`, sha: baseSha })
        }
      )
      if (!createRefRes.ok) {
        sendProblem(response, 502, 'github_branch_failed', `Failed to create branch ${targetBranch}`)
        return true
      }
    }

    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
    const targetUrl = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/${encodedPath}`
    const res = await fetchImpl(targetUrl, {
      method: 'PUT',
      headers: {
        ...ghHeaders(auth.token),
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        message,
        content: Buffer.from(content, 'utf8').toString('base64'),
        branch: targetBranch,
        ...(sha ? { sha } : {})
      })
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      sendProblem(
        response,
        res.status === 409 ? 409 : 502,
        'github_push_failed',
        `GitHub push failed (HTTP ${res.status})`,
        detail.slice(0, 220)
      )
      return true
    }

    const data = (await res.json()) as {
      content?: { sha?: string; html_url?: string }
      commit?: { sha?: string; html_url?: string }
    }

    if (useBranchPr) {
      const prRes = await fetchImpl(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/pulls`, {
        method: 'POST',
        headers: { ...ghHeaders(auth.token), 'content-type': 'application/json' },
        body: JSON.stringify({
          title: message,
          head: targetBranch,
          base: baseBranch,
          body: `Automated PR opened via OpenDKG Workspace for \`${filePath}\`.`
        })
      })
      if (prRes.ok) {
        const prData = (await prRes.json()) as { html_url?: string }
        prUrl = prData.html_url ?? null
      }
    }

    if (workspaceId) {
      await store
        .recordEvent({
          workspaceId,
          type: 'github.file_pushed',
          principalId: principal.id,
          nodeId: null,
          payload: {
            repo: `${parsed.owner}/${parsed.repo}`,
            path: filePath,
            branch: targetBranch,
            prUrl,
            commitSha: data.commit?.sha ?? null
          }
        })
        .catch(() => undefined)
    }

    sendJson(response, 200, {
      ok: true,
      repo: `${parsed.owner}/${parsed.repo}`,
      path: filePath,
      branch: targetBranch,
      prUrl,
      newFileSha: data.content?.sha ?? null,
      commitSha: data.commit?.sha ?? null,
      commitUrl: data.commit?.html_url ?? null
    })
    return true
  }

  return false
}
