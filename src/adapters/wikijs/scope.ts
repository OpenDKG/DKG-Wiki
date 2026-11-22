import { isForbiddenWikiJsScope } from '../../config/index.js'
import { WikiJsError, type WikiJsClient } from './client.js'

export class WikiScopeError extends Error {
  readonly code:
    | 'FORBIDDEN_SCOPE'
    | 'TOKEN_SCOPE'
    | 'TOKEN_SCOPE_UNAVAILABLE'
    | 'TOKEN_UNAUTHENTICATED'

  constructor(code: WikiScopeError['code'], message: string) {
    super(message)
    this.name = 'WikiScopeError'
    this.code = code
  }
}

const permissionChecks = new WeakMap<WikiJsClient, Promise<string[]>>()

async function tokenPermissions(wiki: WikiJsClient): Promise<string[]> {
  const cached = permissionChecks.get(wiki)
  if (cached) return cached
  const check = wiki.getBootstrap().then(
    (bootstrap) => {
      if (bootstrap.user?.authenticated !== true) {
        throw new WikiScopeError('TOKEN_UNAUTHENTICATED', 'Wiki.js token is not authenticated')
      }
      return bootstrap.user.permissions ?? []
    },
    (error: unknown) => {
      // A rejected token answers 401; that is revocation, not an unverifiable scope.
      if (error instanceof WikiJsError && error.status === 401) {
        throw new WikiScopeError('TOKEN_UNAUTHENTICATED', 'Wiki.js token is not authenticated')
      }
      throw error
    }
  )
  permissionChecks.set(wiki, check)
  try {
    return await check
  } catch (error) {
    if (permissionChecks.get(wiki) === check) permissionChecks.delete(wiki)
    throw error
  }
}

/**
 * Bridge tokens may never hold administrator scopes, on any path that can write or
 * at MCP startup. A failed or unauthenticated bootstrap is treated as unverifiable,
 * never as allowed.
 */
export async function assertBridgeTokenScope(
  wiki: WikiJsClient,
  options: { requireWrite?: boolean } = {}
): Promise<string[]> {
  let permissions: string[]
  try {
    permissions = await tokenPermissions(wiki)
  } catch (error) {
    if (error instanceof WikiScopeError) throw error
    throw new WikiScopeError('TOKEN_SCOPE_UNAVAILABLE', 'Wiki.js token scope is unavailable')
  }
  const forbidden = permissions.filter(isForbiddenWikiJsScope)
  if (forbidden.length > 0) {
    throw new WikiScopeError(
      'FORBIDDEN_SCOPE',
      `Wiki.js token holds forbidden permission(s): ${forbidden.join(', ')}`
    )
  }
  if (
    options.requireWrite === true &&
    !permissions.includes('pages') &&
    !permissions.includes('write:pages') &&
    !permissions.includes('pages:write')
  ) {
    throw new WikiScopeError('TOKEN_SCOPE', 'Wiki.js token needs the `pages` scope')
  }
  return permissions
}
