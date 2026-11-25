import {
  capabilityForAction,
  exchangeInstallationToken,
  fetchRepositoryObjects,
  frameUntrustedGithubContent,
  GithubRateLimitError,
  GithubReconciler,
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
  type ApiOptions,
  type GithubActionExecutionInput,
  type RouteContext
} from '../http.js'

const VALID_ACTIONS = new Set<GithubAction>(['comment', 'modify_labels_state', 'open_pr', 'merge_pr'])
const fallbackReconcilers = new WeakMap<ApiOptions, GithubReconciler>()

function resolveReconciler(ctx: RouteContext): GithubReconciler {
  if (ctx.options.githubReconciler) return ctx.options.githubReconciler
  if (ctx.getGithubReconciler) return ctx.getGithubReconciler()
  let existing = fallbackReconcilers.get(ctx.options)
  if (!existing) {
    existing = new GithubReconciler()
    fallbackReconcilers.set(ctx.options, existing)
  }
  return existing
}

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

/** Handles GitHub sync, reconciliation, object details, and outbound action routes. */
export async function handleGithubExtra(ctx: RouteContext): Promise<boolean> {
  const { request, response, url, segments, principal, options, denied, publishLatest } = ctx
  const isV1 = segments[0] === 'api' && segments[1] === 'v1'
  if (!isV1 || segments[2] !== 'github') return false

  if (
    segments[3] === 'objects' &&
    segments[4] &&
    segments[5] === 'details' &&
    segments.length === 6 &&
    request.method === 'GET'
  ) {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const object = await options.github.getObject(segments[4])
    if (!object) {
      sendProblem(response, 404, 'not_found', 'GitHub object not found')
      return true
    }

    const repo = await options.github.getRepository(object.repoId)
    if (!repo) {
      sendProblem(response, 404, 'not_found', 'Repository not found')
      return true
    }

    if (await denied('read', repo.workspaceId, repo.moduleId)) return true

    const reconciler = resolveReconciler(ctx)
    if (!reconciler.budget.canProceed()) {
      sendProblem(
        response,
        429,
        'rate_limit_budget_exhausted',
        'GitHub API rate-limit budget exhausted; try again after reset'
      )
      return true
    }

    if (options.githubDetailsProvider) {
      const details = await options.githubDetailsProvider(repo, object)
      sendJson(response, 200, frameUntrustedGithubContent(details))
      return true
    }

    const token = await githubAppToken(url.searchParams.get('installationId') ?? undefined)
    if (!token) {
      sendProblem(
        response,
        503,
        'not_configured',
        'GitHub details provider or GitHub App credentials are not configured'
      )
      return true
    }

    try {
      const details = await reconciler.fetchObjectDetails({
        token,
        fullName: repo.fullName,
        kind: object.kind,
        number: object.number
      })
      sendJson(response, 200, details)
    } catch (error) {
      if (error instanceof GithubRateLimitError) {
        sendProblem(
          response,
          429,
          'rate_limit_budget_exhausted',
          'GitHub API rate-limit budget exhausted; try again after reset'
        )
        return true
      }
      throw error
    }
    return true
  }

  if (
    segments[3] === 'reconciler' &&
    segments[4] === 'status' &&
    segments.length === 5 &&
    request.method === 'GET'
  ) {
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      sendProblem(response, 400, 'missing_workspace', 'workspaceId is required')
      return true
    }
    if (await denied('read', workspaceId)) return true

    const reconciler = resolveReconciler(ctx)
    sendJson(response, 200, {
      workspaceId,
      budget: reconciler.status(),
      etagCount: reconciler.etags.size,
      lastRunAt: reconciler.lastRunAt
    })
    return true
  }

  if (segments[3] === 'reconcile' && segments.length === 4 && request.method === 'POST') {
    if (!principal) {
      sendProblem(response, 401, 'unauthenticated', 'A bearer token is required')
      return true
    }

    const body = asRecord(await readJsonBody(request))
    const workspaceId = requiredString(body, 'workspaceId')
    if (await denied('maintain', workspaceId)) return true

    const reconciler = resolveReconciler(ctx)
    if (!reconciler.budget.canProceed()) {
      sendProblem(
        response,
        429,
        'rate_limit_budget_exhausted',
        'GitHub API rate-limit budget exhausted; try again after reset'
      )
      return true
    }

    let token: string | null = null
    if (!options.githubSyncProvider) {
      token = await githubAppToken(optionalString(body, 'installationId'))
      if (!token) {
        sendProblem(
          response,
          503,
          'not_configured',
          'GitHub sync provider or GitHub App credentials are not configured'
        )
        return true
      }
    }

    const repos = await options.github.listRepositories(workspaceId)
    let syncedRepos = 0
    let skippedRepos = 0
    let objectsUpserted = 0

    for (const repo of repos) {
      if (options.githubSyncProvider) {
        const projected = await options.githubSyncProvider(repo)
        for (const object of projected) {
          await options.github.upsertObject(repo.id, object)
          objectsUpserted += 1
        }
        await options.github.touchRepositorySync(repo.id)
        syncedRepos += 1
        continue
      }

      if (!reconciler.budget.canProceed()) {
        sendProblem(
          response,
          429,
          'rate_limit_budget_exhausted',
          'GitHub API rate-limit budget exhausted; try again after reset'
        )
        return true
      }

      let result
      try {
        result = await reconciler.reconcileRepository({
          token: token!,
          fullName: repo.fullName
        })
      } catch (error) {
        if (error instanceof GithubRateLimitError) {
          sendProblem(
            response,
            429,
            'rate_limit_budget_exhausted',
            'GitHub API rate-limit budget exhausted; try again after reset'
          )
          return true
        }
        throw error
      }

      if (result.skippedNotModified) {
        skippedRepos += 1
        continue
      }

      for (const object of result.objects) {
        await options.github.upsertObject(repo.id, object)
        objectsUpserted += 1
      }
      await options.github.touchRepositorySync(repo.id)
      syncedRepos += 1
    }

    if (options.githubSyncProvider) {
      reconciler.lastRunAt = new Date().toISOString()
    }

    sendJson(response, 200, {
      syncedRepos,
      skippedRepos,
      objectsUpserted,
      budget: reconciler.status()
    })
    return true
  }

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
