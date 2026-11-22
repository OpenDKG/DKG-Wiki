import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseConfig } from '../../src/config/index.js'
import { startService } from '../../src/service/server.js'
import { createWebhookHandler } from '../../src/sync/webhook.js'
import type { Store } from '../../src/storage/store.js'

const siteId = '0f8fad5b-d9cb-469f-a165-70867728950e'

function workspace(workspaceId: string, contextGraphId: string, namespace = '/docs') {
  return {
    workspaceId,
    contextGraphId,
    namespaces: [namespace],
    wikijs: { baseUrl: 'http://127.0.0.1:9000', siteId, token: 'x'.repeat(40) },
    dkg: { baseUrl: 'http://127.0.0.1:9200', token: 'dkg-token' }
  }
}

describe('service runtime guards', () => {
  it('refuses a non-loopback bind address before creating local state', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-service-unit-'))
    try {
      const config = parseConfig({
        dataDir: join(directory, 'data'),
        workspaces: [workspace('urn:uuid:11111111-1111-4111-8111-111111111111', 'docs')]
      })
      await expect(startService(config, { host: '0.0.0.0', port: 0 })).rejects.toThrow(
        /HTTP server must bind 127\.0\.0\.1 or ::1/
      )
      expect(() => rmSync(join(directory, 'data'), { recursive: true })).toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('leaves no local state when the listen address is already in use', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wikijs-dkg-service-bind-'))
    const blocker = createServer()
    try {
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
      const address = blocker.address()
      if (address === null || typeof address === 'string') throw new Error('no port')
      const config = parseConfig({
        dataDir: join(directory, 'data'),
        workspaces: [workspace('urn:uuid:33333333-3333-4333-8333-333333333333', 'docs')]
      })
      await expect(startService(config, { port: address.port })).rejects.toThrow(
        /EADDRINUSE/
      )
      expect(() => rmSync(join(directory, 'data'), { recursive: true })).toThrow()
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('refuses webhook token routes that share a token or a workspace', () => {
    const config = parseConfig({
      workspaces: [
        workspace('urn:uuid:11111111-1111-4111-8111-111111111111', 'docs', '/docs'),
        workspace('urn:uuid:22222222-2222-4222-8222-222222222222', 'handbook', '/handbook')
      ]
    })
    const [first, second] = config.workspaces
    const store = {} as Store
    const base = {
      workspaces: config.workspaces,
      storeFor: () => store,
      onEvent: () => undefined
    }
    expect(() =>
      createWebhookHandler({
        ...base,
        tokenRoutes: [
          { token: 'token-one-123456', workspaces: [first!] },
          { token: 'token-two-123456', workspaces: [first!] }
        ]
      })
    ).toThrow(/ambiguous webhook workspace route/)
    expect(() =>
      createWebhookHandler({
        ...base,
        tokenRoutes: [
          { token: 'token-one-123456', workspaces: [first!] },
          { token: 'token-one-123456', workspaces: [second!] }
        ]
      })
    ).toThrow(/ambiguous webhook token route/)
    expect(() =>
      createWebhookHandler({
        ...base,
        webhookToken: 'token-one-123456',
        tokenRoutes: [{ token: 'token-two-123456', workspaces: [first!] }]
      })
    ).toThrow(/exactly one of webhookToken or tokenRoutes/)
  })
})
