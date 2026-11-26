// SPDX-License-Identifier: GPL-3.0-or-later
import { createIdentityStore } from '@opendkg/db'
import { init, openFromUrl, type InitOptions, type InitResult } from './init.js'

export interface SetupOptions extends InitOptions {
  projectName?: string
  projectSlug?: string
  moduleName?: string
  moduleSlug?: string
}

export interface SetupResult extends InitResult {
  project: { id: string; slug: string; name: string }
  module: { id: string; slug: string; name: string }
}

function slugify(value: string, fallback: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : fallback
}

/**
 * One-command workspace bootstrap: initialises the database, workspace, admin
 * principal, and initial bearer token, then seeds a default project and module.
 */
export async function setup(options: SetupOptions = {}): Promise<SetupResult> {
  const initResult = await init({
    databaseUrl: options.databaseUrl,
    workspaceName: options.workspaceName,
    workspaceSlug: options.workspaceSlug,
    adminName: options.adminName
  })

  const projectName = options.projectName ?? 'Core'
  const projectSlug = options.projectSlug ?? slugify(projectName, 'core')
  const moduleName = options.moduleName ?? 'General'
  const moduleSlug = options.moduleSlug ?? slugify(moduleName, 'general')

  const handle = openFromUrl(initResult.databaseUrl)
  try {
    const identity = createIdentityStore(handle)
    const project = await identity.createProject({
      workspaceId: initResult.workspace.id,
      slug: projectSlug,
      name: projectName
    })
    const mod = await identity.createModule({
      projectId: project.id,
      slug: moduleSlug,
      name: moduleName
    })

    return {
      ...initResult,
      project: { id: project.id, slug: projectSlug, name: projectName },
      module: { id: mod.id, slug: mod.slug, name: mod.name }
    }
  } finally {
    if (handle.dialect === 'sqlite') handle.raw.close()
    else await handle.pool.end()
  }
}

export interface JoinOptions {
  apiUrl: string
  inviteToken: string
  bearerToken: string
}

export interface JoinResult {
  workspace: { id: string; slug: string; name: string } | null
  role: string
  moduleId: string | null
}

/**
 * Accept a workspace invitation via the API using an authenticated human
 * principal's bearer token.
 */
export async function join(options: JoinOptions): Promise<JoinResult> {
  if (!options.apiUrl) throw new Error('apiUrl is required')
  if (!options.inviteToken) throw new Error('inviteToken is required')
  if (!options.bearerToken) throw new Error('bearerToken is required')

  const base = options.apiUrl.replace(/\/+$/, '')
  const response = await fetch(`${base}/api/v1/invitations/accept`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.bearerToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ token: options.inviteToken })
  })

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`
    try {
      const problem = (await response.json()) as { detail?: string; title?: string; code?: string }
      message = problem.detail ?? problem.title ?? problem.code ?? message
    } catch {
      // Keep HTTP status message when error body is not JSON.
    }
    throw new Error(`failed to accept invitation: ${message}`)
  }

  const data = (await response.json()) as JoinResult
  return {
    workspace: data.workspace,
    role: data.role,
    moduleId: data.moduleId ?? null
  }
}
