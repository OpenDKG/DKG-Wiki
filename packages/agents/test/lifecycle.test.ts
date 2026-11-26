// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { canAcknowledge, canClose, guardTransition, validateHandoff, type TaskStatus } from '../src/index.js'

const base = (from: TaskStatus, to: TaskStatus, overrides: Record<string, unknown> = {}) => ({
  from,
  to,
  actorId: 'prn_agent',
  leaseOwner: null as string | null,
  meta: {} as Record<string, unknown>,
  hasArtifacts: false,
  ...overrides
})

describe('task transitions', () => {
  it('allows the happy path when each guard is satisfied', () => {
    expect(guardTransition(base('backlog', 'assigned', { meta: { assignee: 'prn_agent' } }))).toBeNull()
    expect(
      guardTransition(base('assigned', 'in_progress', { leaseOwner: 'prn_agent' }))
    ).toBeNull()
    expect(
      guardTransition(
        base('in_progress', 'awaiting_review', {
          leaseOwner: 'prn_agent',
          meta: { assignee: 'prn_agent', artifacts: ['node_1'] }
        })
      )
    ).toBeNull()
    expect(
      guardTransition(
        base('awaiting_review', 'done', { actorId: 'prn_human', meta: { assignee: 'prn_agent' } })
      )
    ).toBeNull()
  })

  it('refuses illegal jumps', () => {
    expect(guardTransition(base('backlog', 'done'))).toBe('illegal_transition')
    expect(guardTransition(base('done', 'in_progress'))).toBe('illegal_transition')
  })

  it('requires an assignee, a lease, an artifact, a different reviewer and a reason', () => {
    expect(guardTransition(base('backlog', 'assigned'))).toBe('assignee_required')
    expect(guardTransition(base('assigned', 'in_progress'))).toBe('lease_required')
    expect(guardTransition(base('in_progress', 'awaiting_review', { leaseOwner: 'prn_agent' }))).toBe(
      'artifact_required'
    )
    expect(
      guardTransition(base('awaiting_review', 'done', { meta: { assignee: 'prn_agent' } }))
    ).toBe('reviewer_must_differ')
    expect(guardTransition(base('in_progress', 'blocked'))).toBe('reason_required')
  })

  it('counts a linked artifact as evidence', () => {
    expect(
      guardTransition(base('in_progress', 'awaiting_review', { leaseOwner: 'prn_agent', hasArtifacts: true }))
    ).toBeNull()
  })
})

describe('handoffs', () => {
  it('needs a receiver, a summary and real work', () => {
    expect(validateHandoff({})).toBe('receiver_required')
    expect(validateHandoff({ toPrincipalId: 'prn_1' })).toBe('summary_required')
    expect(validateHandoff({ toPrincipalId: 'prn_1', summary: 'done' })).toBe('work_required')
    expect(
      validateHandoff({ toPrincipalId: 'prn_1', summary: 'done', nextSteps: ['review the PR'] })
    ).toBeNull()
    expect(validateHandoff({ toPrincipalId: 'prn_1', summary: 'stuck', blockers: ['auth'] })).toBeNull()
  })

  it('gates acknowledgement and close by status', () => {
    expect(canAcknowledge('sent')).toBe(true)
    expect(canAcknowledge('closed')).toBe(false)
    expect(canClose('acknowledged')).toBe(true)
    expect(canClose('bogus')).toBe(false)
  })
})
