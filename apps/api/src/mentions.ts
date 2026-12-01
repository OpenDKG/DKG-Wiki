// SPDX-License-Identifier: GPL-3.0-or-later
import { DuplicateLinkError, type IdentityStore, type NodeStore, type PrincipalRow } from '@opendkg/db'
import { authorize } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'

const WIKI_LINK_OR_CODE_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|\[\[([^\]]+)\]\])/g
const PUBLISHED_STATUSES = new Set(['published', 'approved', 'archived'])

/**
 * Rewrite `[[oldKey]]` / `[[oldKey|label]]` / `[[oldKey#heading|label]]` wiki-links
 * outside fenced and inline code spans when a page/node key is renamed.
 */
export function rewriteWikiLinkKeys(markdown: string, oldKey: string, newKey: string): string {
  if (!markdown || !markdown.includes('[[')) return markdown
  const normalizedOld = oldKey.trim().toLowerCase()
  if (!normalizedOld || oldKey === newKey) return markdown

  return markdown.replace(WIKI_LINK_OR_CODE_RE, (full, _token, inner: string | undefined) => {
    if (inner === undefined) return full
    const pipeIdx = inner.indexOf('|')
    const targetAndAnchor = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner
    const labelSuffix = pipeIdx >= 0 ? inner.slice(pipeIdx) : ''
    const hashIdx = targetAndAnchor.indexOf('#')
    const rawTarget = hashIdx >= 0 ? targetAndAnchor.slice(0, hashIdx) : targetAndAnchor
    const anchorSuffix = hashIdx >= 0 ? targetAndAnchor.slice(hashIdx) : ''
    if (rawTarget.trim().toLowerCase() !== normalizedOld) return full
    return `[[${newKey}${anchorSuffix}${labelSuffix}]]`
  })
}

/** Extract `[[target]]` or `[[target|label]]` references outside fenced/inline code blocks. */
export function extractMentions(markdown: string): string[] {
  if (!markdown || !markdown.includes('[[')) return []
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`]*`/g, ' ')

  const seen = new Set<string>()
  const targets: string[] = []
  for (const match of cleaned.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const raw = match[1]!.split('|')[0]!.split('#')[0]!.trim()
    if (!raw) continue
    const lower = raw.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      targets.push(raw)
    }
  }
  return targets
}

/**
 * Reconcile automatic `mentions` edges (`meta: { auto: true }`) extracted from a node's body
 * against same-workspace nodes readable by the authoring principal.
 */
export async function reconcileMentions(input: {
  store: NodeStore
  identity: IdentityStore
  principalId: string
  node: NodeEnvelope
}): Promise<void> {
  const { store, identity, principalId, node } = input
  const existing = await store.links(node.id)
  const autoExisting = existing.outgoing.filter(
    (link) => link.relation === 'mentions' && link.meta?.auto === true
  )

  const targets = extractMentions(node.body)
  if (targets.length === 0 && autoExisting.length === 0) return

  const candidates =
    targets.length > 0
      ? await store.list({ workspaceId: node.workspaceId, limit: 500 })
      : []

  const byKey = new Map<string, NodeEnvelope>()
  const byTitle = new Map<string, NodeEnvelope>()
  for (const candidate of candidates) {
    if (candidate.id === node.id || candidate.deletedAt !== null) continue
    byKey.set(candidate.key.toLowerCase(), candidate)
    if (candidate.title) byTitle.set(candidate.title.toLowerCase(), candidate)
  }

  const desiredIds = new Set<string>()
  for (const ref of targets) {
    const lower = ref.toLowerCase()
    const match = byKey.get(lower) ?? byTitle.get(lower)
    if (!match) continue
    const readable = await authorize(identity, principalId, 'read', {
      workspaceId: match.workspaceId,
      moduleId: match.moduleId
    })
    if (readable) desiredIds.add(match.id)
  }

  for (const link of autoExisting) {
    if (!desiredIds.has(link.toNodeId)) {
      await store.unlink(node.id, link.toNodeId, 'mentions')
    }
  }

  const allExistingTargets = new Set(
    existing.outgoing.filter((link) => link.relation === 'mentions').map((link) => link.toNodeId)
  )
  for (const targetId of desiredIds) {
    if (allExistingTargets.has(targetId)) continue
    try {
      await store.link({
        fromNodeId: node.id,
        toNodeId: targetId,
        relation: 'mentions',
        createdBy: principalId,
        meta: { auto: true }
      })
    } catch (error) {
      if (!(error instanceof DuplicateLinkError)) throw error
    }
  }
}

/**
 * Propagate a page/node `key` rename into referencing workspace pages, notes, and decisions,
 * preserving authorization boundaries, human-approval gates on published knowledge, and links.
 */
export async function rewriteReferencesOnKeyRename(input: {
  store: NodeStore
  identity: IdentityStore
  principal: Pick<PrincipalRow, 'id' | 'kind'>
  oldKey: string
  newNode: NodeEnvelope
}): Promise<string[]> {
  const { store, identity, principal, oldKey, newNode } = input
  if (oldKey === newNode.key) return []

  const [pages, notes, decisions, links] = await Promise.all([
    store.list({ workspaceId: newNode.workspaceId, type: 'page', limit: 500 }),
    store.list({ workspaceId: newNode.workspaceId, type: 'note', limit: 500 }),
    store.list({ workspaceId: newNode.workspaceId, type: 'decision', limit: 500 }),
    store.links(newNode.id)
  ])

  const candidates = new Map<string, NodeEnvelope>()
  for (const node of [...pages, ...notes, ...decisions]) {
    if (node.id !== newNode.id && node.deletedAt === null) {
      candidates.set(node.id, node)
    }
  }
  for (const link of links.incoming) {
    if (link.fromNodeId === newNode.id || candidates.has(link.fromNodeId)) continue
    const source = await store.get(link.fromNodeId)
    if (source && source.deletedAt === null && source.workspaceId === newNode.workspaceId) {
      candidates.set(source.id, source)
    }
  }

  const updatedIds: string[] = []
  for (const refNode of candidates.values()) {
    const nextBody = rewriteWikiLinkKeys(refNode.body, oldKey, newNode.key)
    if (nextBody === refNode.body) continue

    const canWrite = await authorize(identity, principal.id, 'write', {
      workspaceId: refNode.workspaceId,
      moduleId: refNode.moduleId
    })
    if (!canWrite) continue

    if (
      principal.kind !== 'human' &&
      (refNode.type === 'page' || refNode.type === 'decision') &&
      PUBLISHED_STATUSES.has(refNode.status)
    ) {
      continue
    }

    const updatedRef = await store.update({
      id: refNode.id,
      expectedVersion: refNode.version,
      authorPrincipalId: principal.id,
      causeNodeId: newNode.id,
      patch: { body: nextBody }
    })
    await reconcileMentions({
      store,
      identity,
      principalId: principal.id,
      node: updatedRef
    })
    updatedIds.push(updatedRef.id)
  }

  return updatedIds
}
