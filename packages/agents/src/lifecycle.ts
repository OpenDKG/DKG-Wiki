// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Task lifecycle and handoff rules from 05-AGENT_COLLABORATION_ARCHITECTURE.
 * Pure functions: the API supplies the node, the actor and the evidence.
 */

export const TASK_STATUSES = [
  'backlog',
  'assigned',
  'in_progress',
  'needs_assistance',
  'awaiting_review',
  'done',
  'blocked'
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  backlog: ['assigned', 'blocked'],
  assigned: ['in_progress', 'blocked', 'backlog'],
  in_progress: ['needs_assistance', 'awaiting_review', 'blocked'],
  needs_assistance: ['in_progress', 'blocked'],
  awaiting_review: ['done', 'in_progress', 'blocked'],
  blocked: ['in_progress', 'backlog'],
  done: []
}

export interface TransitionInput {
  /** Current status of the task node. */
  from: TaskStatus
  to: TaskStatus
  actorId: string
  /** Effective lease holder, if any. */
  leaseOwner: string | null
  meta: Readonly<Record<string, unknown>>
  /** Whether the task already has at least one linked artifact. */
  hasArtifacts: boolean
  /** Free-text reason, used by the blocked transition. */
  reason?: string | null
}

export type TransitionError =
  | 'illegal_transition'
  | 'assignee_required'
  | 'lease_required'
  | 'artifact_required'
  | 'reviewer_must_differ'
  | 'reason_required'

/** Returns the reason a transition is refused, or null when it is allowed. */
export function guardTransition(input: TransitionInput): TransitionError | null {
  const allowed = TRANSITIONS[input.from]
  if (!allowed || !allowed.includes(input.to)) return 'illegal_transition'

  const assignee = typeof input.meta.assignee === 'string' ? input.meta.assignee : null

  if (input.to === 'assigned' && !assignee) return 'assignee_required'
  if (input.to === 'in_progress' && input.leaseOwner !== input.actorId) return 'lease_required'

  if (input.to === 'awaiting_review') {
    const declared = Array.isArray(input.meta.artifacts) ? input.meta.artifacts.length : 0
    if (!input.hasArtifacts && declared === 0) return 'artifact_required'
  }

  if (input.to === 'done') {
    if (assignee && assignee === input.actorId) return 'reviewer_must_differ'
  }

  if (input.to === 'blocked' && !(input.reason && input.reason.trim().length > 0)) {
    return 'reason_required'
  }

  return null
}

export interface HandoffInput {
  toPrincipalId?: string | null
  summary?: string | null
  blockers?: readonly string[]
  nextSteps?: readonly string[]
}

/**
 * A handoff must transfer work: a receiver, a summary, and at least one
 * blocker or next step. Anything else is a notification, not a handoff.
 */
export function validateHandoff(input: HandoffInput): string | null {
  if (!input.toPrincipalId) return 'receiver_required'
  if (!input.summary || input.summary.trim().length === 0) return 'summary_required'
  const blockers = input.blockers?.filter((item) => item.trim().length > 0) ?? []
  const nextSteps = input.nextSteps?.filter((item) => item.trim().length > 0) ?? []
  if (blockers.length === 0 && nextSteps.length === 0) return 'work_required'
  return null
}

/** Handoff status machine: sent -> acknowledged -> closed, with pickup optional. */
export function canAcknowledge(status: string): boolean {
  return status === 'sent' || status === 'picked_up'
}

export function canClose(status: string): boolean {
  return status === 'sent' || status === 'picked_up' || status === 'acknowledged'
}
