import { DuplicateLinkError, type IdentityStore, type NodeStore } from '@opendkg/db'
import { authorize } from '@opendkg/identity'
import type { NodeEnvelope } from '@opendkg/shared'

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
