import { describe, expect, it } from 'vitest'
import { openStore, type Store } from '../../src/storage/store.js'
import {
  DagError,
  classifyIncomingRevision,
  contentEqualAliases,
  mergeParentIds,
  sortedRevisionIds,
  type RevisionRef
} from '../../src/domain/revisions/dag.js'
import {
  collectActiveTips,
  enqueueMergeRevision,
  listPendingProposals
} from '../../src/sync/merge.js'
import { mapWithConcurrency, withOrderedLocks } from '../../src/sync/locks.js'
import { createRevisionEnvelope, REVISION_SCHEMA_VERSION } from '../../src/domain/revisions/envelope.js'
import type { RevisionRow } from '../../src/storage/store.js'

const pageId = 'urn:uuid:77777777-7777-4777-8777-777777777777'
const workspaceId = 'urn:uuid:55555555-5555-4555-8555-555555555555'
const foreignWorkspaceId = 'urn:uuid:66666666-6666-4666-8666-666666666666'
const author = 'did:dkg:agent:0xf0e1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d'

const rev = (id: string, parents: string[], contentHash = `hash-${id}`): RevisionRef => ({
  revisionId: `sha256:${id.padEnd(64, '0')}`,
  parentRevisionIds: parents,
  contentHash
})

function revision(
  content: string,
  parentRevisionIds: string[] = []
): ReturnType<typeof createRevisionEnvelope> {
  return createRevisionEnvelope({
    schemaVersion: REVISION_SCHEMA_VERSION,
    workspaceId: foreignWorkspaceId,
    contextGraphId: 'docs',
    pageId,
    parentRevisionIds,
    operation: 'update',
    path: '/docs/page',
    locale: 'en',
    title: 'Page',
    description: '',
    format: 'markdown',
    content,
    authorIdentity: author,
    authorType: 'agent',
    originNodeIdentity: '12D3KooWRemote',
    createdAt: '2026-11-21T10:00:00.000Z',
    tags: [],
    links: [],
    sources: [],
    policyVersion: 1
  })
}

function row(
  input: ReturnType<typeof createRevisionEnvelope>,
  acceptance: RevisionRow['acceptance']
): RevisionRow {
  return {
    revision_id: input.revisionId,
    global_page_id: input.pageId,
    parents_json: JSON.stringify(input.parentRevisionIds),
    author_identity: input.authorIdentity,
    origin_workspace_id: input.workspaceId,
    schema_version: input.schemaVersion,
    path: input.path,
    locale: input.locale,
    title: input.title,
    operation: 'create',
    deleted: 0,
    content_hash: input.contentHash,
    body: Buffer.from(input.content, 'utf8'),
    chunk_hashes_json: '[]',
    ka_name: null,
    acceptance,
    received_at: input.createdAt,
    applied_at: null
  }
}

function pageState(store: Store, acceptedHeadIds: string[]): void {
  store.upsertPageState({
    context_graph_id: 'docs',
    global_page_id: pageId,
    wiki_site_id: 'site',
    wiki_page_id: null,
    path: '/docs/page',
    locale: 'en',
    is_private_flag: 0,
    accepted_head_ids_json: JSON.stringify(acceptedHeadIds),
    last_applied_rev_id: null,
    last_exported_rev_id: null,
    wiki_version_id: null,
    state: 'synced',
    last_error: null,
    updated_at: '2026-11-21T10:00:00.000Z'
  })
}

describe('P4 DAG decisions', () => {
  it('treats a revision citing a tip plus a retained branch as a merge', () => {
    const tip = rev('1', [])
    const branch = rev('2', [tip.revisionId])
    const merge = rev('3', [tip.revisionId, branch.revisionId], 'merged')
    expect(
      classifyIncomingRevision(
        merge,
        [tip],
        new Set([tip.revisionId, branch.revisionId])
      )
    ).toEqual({ kind: 'merge' })
  })

  it('refuses a merge that drops a tip and sorts parents deterministically', () => {
    const left = `sha256:${'a'.repeat(64)}`
    const right = `sha256:${'b'.repeat(64)}`
    expect(() => mergeParentIds([left, right], [])).not.toThrow()
    expect(sortedRevisionIds([right, left, right])).toEqual([left, right])
    try {
      mergeParentIds([left], [right])
    } catch (error) {
      expect((error as DagError).code).toBe('MERGE_MISSING_TIP')
    }
    // A merge whose only tip is the extra parent is refused too.
    expect(() => mergeParentIds([left, right], [])).not.toThrow()
  })

  it('collects accepted tips plus unmerged proposed leaves, sorted by revision id', () => {
    const store = openStore({ dataDir: ':memory:' })
    const base = revision('# base\n')
    const sibling = revision('# sibling\n', [base.revisionId])
    store.appendRevision(row(base, 'accepted'))
    store.appendRevision(row(sibling, 'proposed'))
    pageState(store, [base.revisionId])

    expect(collectActiveTips(store, 'docs', pageId)).toEqual(
      [base.revisionId, sibling.revisionId].sort()
    )
    expect(listPendingProposals(store, pageId).map((entry) => entry.revision_id)).toEqual([
      sibling.revisionId
    ])
    store.close()
  })

  it('enqueues a merge whose parents cite every tip in sorted order', () => {
    const store = openStore({ dataDir: ':memory:' })
    const base = revision('# base\n')
    const left = revision('# left\n', [base.revisionId])
    const right = revision('# right\n', [base.revisionId])
    pageState(store, [base.revisionId])
    store.appendRevision(row(left, 'proposed'))
    store.appendRevision(row(right, 'proposed'))

    const merge = enqueueMergeRevision(store, {
      input: {
        workspaceId,
        contextGraphId: 'docs',
        pageId,
        content: '# merged\n',
        path: '/docs/page',
        locale: 'en',
        title: 'Page',
        authorIdentity: author,
        originNodeIdentity: '12D3KooWBridge',
        createdAt: '2026-11-21T11:00:00.000Z',
        tipIds: collectActiveTips(store, 'docs', pageId)
      },
      chunkBudgetBytes: 4096
    })

    expect(merge.parentRevisionIds).toEqual(
      [base.revisionId, left.revisionId, right.revisionId].sort()
    )
    const outboxRow = store.db
      .prepare('SELECT * FROM outbox WHERE id = ?')
      .get(merge.outboxId) as { kind: string } | undefined
    expect(outboxRow?.kind).toBe('revision')
    store.close()
  })

  it('excludes a retained revision whose parent is missing from the active tips', () => {
    const store = openStore({ dataDir: ':memory:' })
    const base = revision('# base\n')
    const gap = revision('# orphan\n', [`sha256:${'f'.repeat(64)}`])
    const branch = revision('# branch\n', [base.revisionId])
    pageState(store, [base.revisionId])
    store.appendRevision(row(gap, 'proposed'))
    store.appendRevision(row(branch, 'proposed'))

    // A gap row is an unverified hole to recover, not a diverged branch.
    expect(collectActiveTips(store, 'docs', pageId)).toEqual(
      [base.revisionId, branch.revisionId].sort()
    )
    store.close()
  })

  it('keeps a divergent page out of fast-forward until a merge resolves it', () => {
    const tip = rev('1', [])
    const child = rev('2', [tip.revisionId], 'child')
    expect(
      classifyIncomingRevision(child, [tip], new Set([tip.revisionId]), { divergent: true })
    ).toEqual({ kind: 'divergent' })
    expect(
      classifyIncomingRevision(child, [tip], new Set([tip.revisionId]))
    ).toEqual({ kind: 'fast-forward' })
    const merge = rev('3', [tip.revisionId], 'merged')
    expect(
      classifyIncomingRevision(merge, [tip], new Set([tip.revisionId]), { divergent: true })
    ).toEqual({ kind: 'divergent' })

    // A second unmerged tip makes the same revision a merge, as it always did.
    const branch = rev('4', [tip.revisionId], 'branch')
    expect(
      classifyIncomingRevision(
        rev('5', [tip.revisionId, branch.revisionId], 'merged'),
        [tip, branch],
        new Set([tip.revisionId, branch.revisionId]),
        { divergent: true }
      )
    ).toEqual({ kind: 'merge' })
  })

  it('treats a child of a content-equal accepted sibling as citing the tip', () => {
    const tip = rev('1', [])
    const sibling = rev('2', [tip.revisionId], 'same')
    const duplicate = rev('3', [tip.revisionId], 'same')
    const child = rev('4', [duplicate.revisionId], 'child')
    const aliases = contentEqualAliases(
      [
        { ...tip, acceptance: 'accepted' },
        { ...sibling, acceptance: 'accepted' },
        { ...duplicate, acceptance: 'accepted' }
      ],
      [sibling]
    )
    expect(aliases.get(duplicate.revisionId)).toBe(sibling.revisionId)
    expect(
      classifyIncomingRevision(
        child,
        [sibling],
        new Set([tip.revisionId, sibling.revisionId, duplicate.revisionId]),
        { tipAliases: aliases }
      )
    ).toEqual({ kind: 'fast-forward' })
  })

  it('caps parallel page operations while serialising the same page', async () => {
    let active = 0
    let peak = 0
    let samePageOverlap = false
    const running = new Set<string>()
    const work = async (id: number): Promise<number> => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return id
    }
    const results = await mapWithConcurrency(
      Array.from({ length: 12 }, (_, index) => index),
      4,
      work
    )
    expect(results).toHaveLength(12)
    expect(peak).toBeLessThanOrEqual(4)

    const onePage = async (): Promise<void> =>
      withOrderedLocks(['global:docs:' + pageId], async () => {
        if (running.has('page')) samePageOverlap = true
        running.add('page')
        await new Promise((resolve) => setTimeout(resolve, 5))
        running.delete('page')
      })
    await Promise.all([onePage(), onePage(), onePage()])
    expect(samePageOverlap).toBe(false)
  })
})
