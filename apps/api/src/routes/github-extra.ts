import {
  capabilityForAction,
  exchangeInstallationToken,
  fetchRepositoryObjects,
  hasCapability,
  signAppJwt,
  type GithubAction,
  type ProjectedObject
} from '@opendkg/github'
import {
  asRecord,
  optionalString,
  readJsonBody,
  requiredString,
  sendJson,
  sendProblem,
  type GithubActionExecutionInput,
  type RouteContext
} from '../http.js'

const VALID_ACTIONS = new Set<GithubAction>(['comment', 'modify_labels_state', 'open_pr', 'merge_pr'])

async function githubAppToken(installationId?: string): Promise<string | null> {
  const appId = process.env.GITHUB_APP_ID
  const privateKeyPem = process.env.GITHUB_APP_PRIVATE_KEY
  const effectiveInstallationId = installationId ?? process.env.GITHUB_APP_INSTALLATION_ID
  if (!appId || !privateKeyPem || !effectiveInstallationId) return null
  const jwt = signAppJwt({ appId, privateKeyPem })
  return exchangeInstallationToken({ jwt, installationId: effectiveInstallationId })
}

async function executeViaGithubRest(token: string, input: GithubActionExecutionInput): Promise<unknown> {
  const base = `https://api.github.com/repos/${input.repoFullName}`
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'opendkg-wiki',
    'x-github-api-version': '2022-11-28'
  }

  let url = ''
  let method = 'POST'
  if (input.action === 'comment') {
    url = `${base}/issues/${input.targetNumber}/comments`
  } else if (input.action === 'modify_labels_state') {
    url = `${base}/issues/${input.targetNumber}`
    method = 'PATCH'
  } else if (input.action === 'open_pr') {
    url = `${base}/pulls`
  } else {
    url = `${base}/pulls/${input.targetNumber}/merge`
    method = 'PUT'
  }

  const res = await fetch(url, { method, headers, body: JSON.stringify(input.payload) })
  if (!res.ok) {
    throw new Error(`github_action_failed:${res.status}`)
  }
  return res.json()
}

/** Handles `POST /api/v1/github/repositories/:id/sync` and `POST /api/v1/github/actions`. */
export async function handleGithubExtra(ctx: RouteContext): Promise<boolean> {
  const { request, response, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1 || segments[2] !== 'github') return false

  if (
    segments[3] === 'repositories' &&
    segments[4] &&
    segments[5] === 'sync' &&
    segments.length === 6 &&
    request.method === 'POST'
  ) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const repo = await options.github.getRepository(segments[4])
    if (!repo) {
      sendProblem(response, 404, 'not_found', 'Repository not found')
      return true
    }
    if (await denied('maintain', repo.workspaceId, repo.moduleId)) return true

    const body = asRecord(await readJsonBody(request))
    let projected: ProjectedObject[]

    if (options.githubSyncProvider) {
      projected = await options.githubSyncProvider(repo)
    } else {
      const token = await githubAppToken(optionalString(body, 'installationId'))
      if (!token) {
        sendProblem(response, 503, 'not_configured', 'GitHub sync provider or GitHub App credentials are not configured')
        return true
      }
      projected = await fetchRepositoryObjects({ token, fullName: repo.fullName })
    }

    const items = []
    for (const object of projected) {
      items.push(await options.github.upsertObject(repo.id, object))
    }
    const updatedRepo = (await options.github.touchRepositorySync(repo.id)) ?? repo

    sendJson(response, 200, {
      repository: updatedRepo,
      syncedCount: items.length,
      items
    })
    return true
  }

  if (segments[3] === 'actions' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const body = asRecord(await readJsonBody(request))
    const workspaceId = requiredString(body, 'workspaceId')
    const rawAction = requiredString(body, 'action')
    if (!VALID_ACTIONS.has(rawAction as GithubAction)) {
      sendProblem(response, 400, 'invalid_action', 'action must be comment, modify_labels_state, open_pr or merge_pr')
      return true
    }
    const action = rawAction as GithubAction
    const repoFullName = requiredString(body, 'repoFullName')

    let targetNumber: number | null = null
    if (body.targetNumber !== undefined && body.targetNumber !== null) {
      if (typeof body.targetNumber !== 'number' || !Number.isInteger(body.targetNumber) || body.targetNumber < 1) {
        sendProblem(response, 400, 'invalid_targetNumber', 'targetNumber must be a positive integer')
        return true
      }
      targetNumber = body.targetNumber
    }

    const payload = body.payload === undefined ? {} : asRecord(body.payload)
    const repo = await options.github.getRepositoryByFullName(repoFullName)
    const scopedModuleId = repo && repo.workspaceId === workspaceId ? repo.moduleId : undefined
    if (await denied('write', workspaceId, scopedModuleId)) return true

    const requiredCapability = capabilityForAction(action)
    if (!hasCapability({ kind: principal.kind, capabilities: principal.capabilities }, requiredCapability)) {
      const isMergeByNonHuman = action === 'merge_pr' && principal.kind !== 'human'
      const code = isMergeByNonHuman ? 'human_approval_required' : 'capability_denied'
      const title = isMergeByNonHuman
        ? 'Agents cannot merge pull requests; human approval is required'
        : `Principal lacks ${requiredCapability} capability`

      await options.store.recordEvent({
        workspaceId,
        type: 'github.action_denied',
        principalId: principal.id,
        nodeId: null,
        payload: {
          action,
          capability: requiredCapability,
          repoFullName,
          targetNumber,
          reason: code
        }
      })
      await publishLatest(workspaceId)
      sendProblem(response, 403, code, title)
      return true
    }

    if (!repo || repo.workspaceId !== workspaceId) {
      sendProblem(response, 409, 'repo_not_in_workspace', 'Repository is not linked to this workspace')
      return true
    }

    if (action !== 'open_pr' && targetNumber === null) {
      sendProblem(response, 400, 'missing_targetNumber', 'targetNumber is required for this action')
      return true
    }

    const executionInput: GithubActionExecutionInput = {
      workspaceId,
      action,
      repoFullName,
      targetNumber,
      payload,
      principal
    }

    let result: unknown
    if (options.githubActionExecutor) {
      result = await options.githubActionExecutor(executionInput)
    } else {
      const token = await githubAppToken(optionalString(body, 'installationId'))
      if (!token) {
        sendProblem(response, 503, 'not_configured', 'GitHub action executor is not configured')
        return true
      }
      result = await executeViaGithubRest(token, executionInput)
    }

    await options.store.recordEvent({
      workspaceId,
      type: 'github.action_executed',
      principalId: principal.id,
      nodeId: null,
      payload: {
        action,
        capability: requiredCapability,
        repoFullName,
        targetNumber
      }
    })
    await publishLatest(workspaceId)

    sendJson(response, 200, {
      executed: true,
      action,
      repoFullName,
      targetNumber,
      result: result ?? null
    })
    return true
  }

  return false
}
