import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { capabilitiesFor, hasCapability, mapEvent, verifySignature } from '../src/index.js'

const secret = 's3cret'
const body = JSON.stringify({ action: 'opened' })
const sign = (value: string) => `sha256=${createHmac('sha256', secret).update(value).digest('hex')}`

describe('webhook verification', () => {
  it('accepts a correct signature and refuses everything else', () => {
    expect(verifySignature(secret, body, sign(body))).toBe(true)
    expect(verifySignature(secret, body, sign(body + ' '))).toBe(false)
    expect(verifySignature(secret, body, 'sha1=deadbeef')).toBe(false)
    expect(verifySignature(secret, body, undefined)).toBe(false)
    expect(verifySignature('other', body, sign(body))).toBe(false)
  })
})

describe('event mapping', () => {
  it('maps an issue and hashes its body instead of storing it', () => {
    const mapped = mapEvent('issues', {
      action: 'opened',
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      issue: {
        number: 7,
        state: 'open',
        title: 'Lease race',
        body: 'two claims',
        user: { login: 'alice' },
        updated_at: '2026-11-25T00:00:00Z'
      }
    })

    expect(mapped?.repoFullName).toBe('OpenDKG/DKG-Wiki')
    expect(mapped?.object).toMatchObject({
      kind: 'issue',
      number: 7,
      state: 'open',
      title: 'Lease race',
      authorLogin: 'alice'
    })
    expect(mapped?.object?.bodyDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(mapped?.object)).not.toContain('two claims')
  })

  it('maps a merged pull request', () => {
    const mapped = mapEvent('pull_request', {
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      pull_request: { number: 42, state: 'closed', merged: true, title: 'Memory', user: { login: 'bob' } }
    })
    expect(mapped?.object).toMatchObject({ kind: 'pull_request', number: 42, state: 'merged' })
  })

  it('maps check state onto the pull request', () => {
    const mapped = mapEvent('check_run', {
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      check_run: { status: 'completed', conclusion: 'success', pull_requests: [{ number: 9 }] }
    })
    expect(mapped?.object).toMatchObject({ kind: 'pull_request', number: 9, checks: 'passing' })

    const failing = mapEvent('check_suite', {
      repository: { full_name: 'OpenDKG/DKG-Wiki' },
      check_suite: { status: 'completed', conclusion: 'failure', pull_requests: [{ number: 9 }] }
    })
    expect(failing?.object?.checks).toBe('failing')
  })

  it('ignores events it was not asked to handle', () => {
    expect(mapEvent('issue_comment', { repository: { full_name: 'x/y' } })).toBeNull()
    expect(mapEvent('issues', {})).toBeNull()
  })
})

describe('capabilities', () => {
  it('gives humans every capability and agents only what they were granted', () => {
    expect(capabilitiesFor({ kind: 'human', capabilities: [] })).toHaveLength(5)
    expect(
      hasCapability({ kind: 'agent', capabilities: ['github.comment'] }, 'github.comment')
    ).toBe(true)
    expect(hasCapability({ kind: 'agent', capabilities: ['github.comment'] }, 'github.open_pr')).toBe(false)
  })

  it('never lets an agent merge, even if the list is tampered with', () => {
    expect(
      hasCapability({ kind: 'agent', capabilities: ['github.merge_pr'] }, 'github.merge_pr')
    ).toBe(false)
  })
})
