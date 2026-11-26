// SPDX-License-Identifier: GPL-3.0-or-later
import { TASK_STATUSES, type TaskStatus } from '@opendkg/agents'
import { ROLES, type Role } from '@opendkg/identity'
import { LINK_RELATIONS, NODE_TYPES, type LinkRelation, type NodeType } from '@opendkg/shared'

/**
 * Typed HTTP boundary validation error mapped to RFC 9457 `400 invalid_request`.
 */
export class ValidationError extends Error {
  readonly status = 400
  readonly code = 'invalid_request'

  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
  }
}

export function validateEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new ValidationError(`${field} must be one of: ${allowed.join(', ')}`)
  }
  return value as T
}

export function validateNodeType(value: unknown, field = 'type'): NodeType {
  return validateEnum(value, NODE_TYPES, field)
}

export function validateLinkRelation(value: unknown, field = 'relation'): LinkRelation {
  return validateEnum(value, LINK_RELATIONS, field)
}

export function validateRole(value: unknown, field = 'role'): Role {
  return validateEnum(value, ROLES, field)
}

export function validateTaskStatus(value: unknown, field = 'to'): TaskStatus {
  return validateEnum(value, TASK_STATUSES, field)
}

export function validateNonEmptyString(
  value: unknown,
  field: string,
  maxLength = 4096
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`)
  }
  if (value.length > maxLength) {
    throw new ValidationError(`${field} must not exceed ${maxLength} characters`)
  }
  return value
}

export function validateOptionalNonEmptyString(
  value: unknown,
  field: string,
  maxLength = 4096
): string | undefined {
  if (value === undefined) return undefined
  return validateNonEmptyString(value, field, maxLength)
}

export function validateOptionalNodeKey(
  value: unknown,
  field: string,
  maxLength = 512
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`)
  }
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${field} must not exceed ${maxLength} characters`)
  }
  if (/[#|]|\[\[|\]\]/.test(trimmed)) {
    throw new ValidationError(`${field} must not contain #, |, [[, or ]]`)
  }
  return trimmed
}

export function validateOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`)
  }
  return value
}

export function validateOptionalNullableString(
  value: unknown,
  field: string
): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a non-empty string or null`)
  }
  return value
}

export function validateOptionalRecord(
  value: unknown,
  field: string
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${field} must be a plain object`)
  }
  return value as Record<string, unknown>
}

export function validatePositiveInt(
  value: unknown,
  field: string,
  options: { min?: number; max?: number } = {}
): number {
  const min = options.min ?? 1
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  let parsed: number
  if (typeof value === 'number') {
    parsed = value
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    parsed = Number(value.trim())
  } else {
    throw new ValidationError(`${field} must be an integer`)
  }
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ValidationError(`${field} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

export function parseLimitQuery(raw: string | null, fallback = 50, max = 500): number {
  if (raw === null || raw === '') return fallback
  return validatePositiveInt(raw, 'limit', { min: 1, max })
}

export function parseOffsetQuery(raw: string | null, max = 100_000): number {
  if (raw === null || raw === '') return 0
  return validatePositiveInt(raw, 'offset', { min: 0, max })
}

export interface CreateNodeInputValidated {
  workspaceId: string
  projectId: string
  moduleId: string | null
  type: NodeType
  key: string
  title?: string
  body?: string
  status: string
  meta: Record<string, unknown>
  causeNodeId: string | null
}

export function validateCreateNodeBody(body: Record<string, unknown>): CreateNodeInputValidated {
  return {
    workspaceId: validateNonEmptyString(body.workspaceId, 'workspaceId', 256),
    projectId: validateNonEmptyString(body.projectId, 'projectId', 256),
    moduleId: validateOptionalNullableString(body.moduleId, 'moduleId') ?? null,
    type: validateNodeType(body.type, 'type'),
    key: validateNonEmptyString(body.key, 'key', 512),
    title: validateOptionalNonEmptyString(body.title, 'title', 1024),
    body: validateOptionalString(body.body, 'body'),
    status: validateNonEmptyString(body.status, 'status', 64),
    meta: validateOptionalRecord(body.meta, 'meta') ?? {},
    causeNodeId: validateOptionalNullableString(body.causeNodeId, 'causeNodeId') ?? null
  }
}

export interface PatchNodeInputValidated {
  key?: string
  title?: string
  body?: string
  status?: string
  hasModuleId: boolean
  moduleId?: string | null
  meta?: Record<string, unknown>
  causeNodeId?: string | null
}

export function validatePatchNodeBody(body: Record<string, unknown>): PatchNodeInputValidated {
  const hasModuleId = Object.prototype.hasOwnProperty.call(body, 'moduleId')
  return {
    key: validateOptionalNodeKey(body.key, 'key', 512),
    title: validateOptionalNonEmptyString(body.title, 'title', 1024),
    body: validateOptionalString(body.body, 'body'),
    status: validateOptionalNonEmptyString(body.status, 'status', 64),
    hasModuleId,
    moduleId: hasModuleId ? validateOptionalNullableString(body.moduleId, 'moduleId') ?? null : undefined,
    meta: validateOptionalRecord(body.meta, 'meta'),
    causeNodeId: validateOptionalNullableString(body.causeNodeId, 'causeNodeId')
  }
}

export interface CreateLinkInputValidated {
  toNodeId: string
  relation: LinkRelation
  meta?: Record<string, unknown>
}

export function validateCreateLinkBody(body: Record<string, unknown>): CreateLinkInputValidated {
  return {
    toNodeId: validateNonEmptyString(body.toNodeId, 'toNodeId', 256),
    relation: validateLinkRelation(body.relation, 'relation'),
    meta: validateOptionalRecord(body.meta, 'meta')
  }
}

export interface TaskTransitionInputValidated {
  to: TaskStatus
  reason: string | null
}

export function validateTaskTransitionBody(body: Record<string, unknown>): TaskTransitionInputValidated {
  const rawReason = body.reason
  let reason: string | null = null
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') {
      throw new ValidationError('reason must be a string or null')
    }
    reason = rawReason
  }
  return {
    to: validateTaskStatus(body.to, 'to'),
    reason
  }
}
