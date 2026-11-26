// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The only surface through which the memory engine talks to a DKG node.
 *
 * A real adapter speaks the V10 HTTP API; the fake below is used by tests and
 * by Local mode before a node is configured. Nothing above this boundary may
 * assume that a successful call means a peer received anything.
 */
export interface DkgAdapter {
  putWorking(input: {
    revisionId: string
    content: string
    nodeId?: string
    workspaceId?: string
    subgraph?: string
  }): Promise<{ dkgRef: string }>
  shareToSwm(input: {
    revisionId: string
    content: string
    subgraph: string
    peers: string[]
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }>
  archive(input: {
    revisionId: string
    content: string
    subgraph: string
    nodeId?: string
    workspaceId?: string
  }): Promise<{ dkgRef: string }>
  fetch(revisionId: string): Promise<{ content: string } | null>
  fetchArchive(revisionId: string): Promise<{ content: string } | null>
}

/** In-memory node used by tests and by Local mode when no node is configured. */
export class FakeDkgAdapter implements DkgAdapter {
  readonly working = new Map<string, string>()
  readonly shared = new Map<string, string>()
  readonly archived = new Map<string, string>()

  /** Number of upcoming share calls that should fail, to exercise retries. */
  failShareTimes = 0
  failArchiveTimes = 0

  async putWorking(input: { revisionId: string; content: string }): Promise<{ dkgRef: string }> {
    this.working.set(input.revisionId, input.content)
    return { dkgRef: `wm://${input.revisionId}` }
  }

  async shareToSwm(input: {
    revisionId: string
    content: string
    subgraph: string
    peers: string[]
  }): Promise<{ dkgRef: string }> {
    if (this.failShareTimes > 0) {
      this.failShareTimes -= 1
      throw new Error('swm/share failed: node unreachable')
    }
    this.shared.set(input.revisionId, input.content)
    return { dkgRef: `swm://${input.subgraph}/${input.revisionId}` }
  }

  async archive(input: {
    revisionId: string
    content: string
    subgraph: string
  }): Promise<{ dkgRef: string }> {
    if (this.failArchiveTimes > 0) {
      this.failArchiveTimes -= 1
      throw new Error('vm/publish failed: archive unavailable')
    }
    this.archived.set(input.revisionId, input.content)
    return { dkgRef: `ual://${input.subgraph}/${input.revisionId}` }
  }

  async fetch(revisionId: string): Promise<{ content: string } | null> {
    const content = this.shared.get(revisionId) ?? this.working.get(revisionId)
    return content === undefined ? null : { content }
  }

  async fetchArchive(revisionId: string): Promise<{ content: string } | null> {
    const content = this.archived.get(revisionId)
    return content === undefined ? null : { content }
  }

  /** Simulates SWM TTL expiry: shared memory disappears, the archive does not. */
  expireSharedMemory(): void {
    this.shared.clear()
    this.working.clear()
  }
}
