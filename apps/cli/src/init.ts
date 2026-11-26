// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createIdentityStore,
  migrate,
  openPgDatabase,
  openSqliteDatabase,
  type DbHandle
} from '@opendkg/db'
import { generateToken, hashToken } from '@opendkg/identity'

export function openFromUrl(databaseUrl: string): DbHandle {
  return databaseUrl.startsWith('postgres')
    ? openPgDatabase(databaseUrl)
    : openSqliteDatabase(databaseUrl.replace(/^file:/, ''))
}

export async function countWorkspaces(handle: DbHandle): Promise<number> {
  if (handle.dialect === 'sqlite') {
    const row = handle.raw.prepare('SELECT COUNT(*) AS count FROM workspaces').get() as { count: number }
    return row.count
  }
  const { rows } = await handle.pool.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM workspaces')
  return rows[0]?.count ?? 0
}

export interface InitOptions {
  databaseUrl?: string
  workspaceName?: string
  workspaceSlug?: string
  adminName?: string
}

export interface InitResult {
  databaseUrl: string
  workspace: { id: string; slug: string; name: string }
  principal: { id: string; displayName: string }
  token: string
  tokenExpiresAt: string | null
}

/**
 * First-run bootstrap: the only supported way to obtain the first credential.
 * The token is returned once and stored only as a hash.
 */
export async function init(options: InitOptions = {}): Promise<InitResult> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? './opendkg.db'
  const handle = openFromUrl(databaseUrl)
  await migrate(handle)

  try {
    if ((await countWorkspaces(handle)) > 0) {
      throw new Error('this database is already initialised; run `opendkg doctor` instead')
    }

    const identity = createIdentityStore(handle)
    const workspace = await identity.createWorkspace({
      slug: options.workspaceSlug ?? 'default',
      name: options.workspaceName ?? 'Default workspace'
    })
    const principal = await identity.createPrincipal({
      kind: 'human',
      displayName: options.adminName ?? 'Admin'
    })
    await identity.createMembership({ workspaceId: workspace.id, principalId: principal.id, role: 'admin' })

    const token = generateToken()
    const record = await identity.createToken({
      principalId: principal.id,
      tokenHash: hashToken(token),
      label: 'initial'
    })

    return {
      databaseUrl,
      workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
      principal: { id: principal.id, displayName: principal.displayName },
      token,
      tokenExpiresAt: record.expiresAt
    }
  } finally {
    if (handle.dialect === 'sqlite') handle.raw.close()
    else await handle.pool.end()
  }
}
