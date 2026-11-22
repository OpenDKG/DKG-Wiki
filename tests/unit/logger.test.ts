import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/logger.js'

function capture(): { lines: string[]; destination: { write(line: string): void } } {
  const lines: string[] = []
  return { lines, destination: { write: (line: string) => lines.push(line) } }
}

describe('logger redaction', () => {
  it('redacts nested tokens and credential headers', () => {
    const { lines, destination } = capture()
    const log = createLogger({ level: 'info', destination })

    log.info(
      {
        user: {
          token: 'nested-token-secret',
          headers: {
            authorization: 'Bearer header-secret',
            cookie: 'session=cookie-secret'
          }
        },
        dkg: { token: 'dkg-token-secret' },
        workspaces: [{ wikijs: { token: 'workspace-secret' } }]
      },
      'redaction probe'
    )

    const output = lines.join('')
    expect(output).not.toContain('nested-token-secret')
    expect(output).not.toContain('header-secret')
    expect(output).not.toContain('cookie-secret')
    expect(output).not.toContain('dkg-token-secret')
    expect(output).not.toContain('workspace-secret')
    expect(output).toContain('[redacted]')
  })
})
