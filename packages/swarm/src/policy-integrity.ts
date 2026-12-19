// SPDX-License-Identifier: MIT
// Ported from OpenDKG/dkgswarm (policy-integrity.mjs) using WebCrypto so it runs in both Node >= 22 and Cloudflare Workers.

export const POLICY_PIN_CODES = Object.freeze({
  MISSING: 'POLICY_PIN_MISSING',
  UNREADABLE: 'POLICY_PIN_UNREADABLE',
  MALFORMED: 'POLICY_PIN_MALFORMED',
  INCOMPLETE: 'POLICY_PIN_INCOMPLETE',
  IDENTITY: 'POLICY_PIN_IDENTITY_MISMATCH',
  INTEGRITY: 'POLICY_PIN_INTEGRITY_MISMATCH',
  UNAVAILABLE: 'POLICY_PIN_UNAVAILABLE'
} as const)

export type PolicyPinCode = (typeof POLICY_PIN_CODES)[keyof typeof POLICY_PIN_CODES]

export interface PolicyPin {
  version: number
  sha256: string
  contextGraphId?: string
}

export interface SwarmPolicyDocument {
  kind: 'swarm-coordination-policy'
  version: number
  contextGraphId: string
  [key: string]: unknown
}

export class PolicyPinError extends Error {
  public readonly code: PolicyPinCode

  constructor(code: PolicyPinCode, message: string) {
    super(message)
    this.name = 'PolicyPinError'
    this.code = code
  }
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export async function sha256HexAsync(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const arr = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/** The digest is pinned outside the graph. A graph writer cannot change trusted policy bytes. */
export async function policyDigest(policy: unknown): Promise<string> {
  return sha256HexAsync(JSON.stringify(policy))
}

/** Validates a pin object without destructuring it first, so a missing pin is never a raw TypeError. */
export function validatePolicyPin(pin: unknown): PolicyPin {
  if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) {
    throw new PolicyPinError(POLICY_PIN_CODES.MISSING, 'Owner policy integrity pin missing or invalid')
  }
  const obj = pin as Record<string, unknown>
  const version = obj.version
  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256 : ''
  const contextGraphId = typeof obj.contextGraphId === 'string' ? obj.contextGraphId : undefined
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new PolicyPinError(POLICY_PIN_CODES.INCOMPLETE, 'Owner policy integrity pin missing or invalid')
  }
  return { version, sha256, contextGraphId }
}

/** Readiness view used by /health and /readyz; liveness stays separate. */
export function policyReadinessFromPin(pin: unknown):
  | { ready: true; version: number }
  | { ready: false; code: PolicyPinCode; message: string } {
  try {
    const validated = validatePolicyPin(pin)
    return { ready: true, version: validated.version }
  } catch (error) {
    return {
      ready: false,
      code: error instanceof PolicyPinError ? error.code : POLICY_PIN_CODES.INCOMPLETE,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function verifyPolicyObject(
  policy: unknown,
  pin: unknown
): Promise<SwarmPolicyDocument> {
  const { version, sha256, contextGraphId } = validatePolicyPin(pin)
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new PolicyPinError(POLICY_PIN_CODES.MALFORMED, 'Owner policy malformed in Shared Working Memory')
  }
  const doc = policy as Record<string, unknown>
  if (
    doc.kind !== 'swarm-coordination-policy' ||
    doc.version !== version ||
    (contextGraphId && doc.contextGraphId !== contextGraphId)
  ) {
    throw new PolicyPinError(POLICY_PIN_CODES.IDENTITY, 'Owner policy identity mismatch')
  }
  const actual = await policyDigest(policy)
  if (!constantTimeEqualHex(actual, sha256)) {
    throw new PolicyPinError(POLICY_PIN_CODES.INTEGRITY, 'Owner policy integrity mismatch')
  }
  return doc as SwarmPolicyDocument
}

export async function verifyPolicyBindings(
  bindings: unknown,
  pin: unknown
): Promise<SwarmPolicyDocument> {
  validatePolicyPin(pin)
  if (!Array.isArray(bindings) || bindings.length !== 1) {
    throw new PolicyPinError(
      POLICY_PIN_CODES.UNAVAILABLE,
      'Owner policy unavailable or ambiguous in Shared Working Memory'
    )
  }
  const first = bindings[0] as { o?: unknown } | undefined
  const rawO = typeof first?.o === 'string' ? first.o : (first?.o as { value?: unknown } | undefined)?.value
  if (typeof rawO !== 'string') {
    throw new PolicyPinError(
      POLICY_PIN_CODES.UNAVAILABLE,
      'Owner policy unavailable or ambiguous in Shared Working Memory'
    )
  }
  let policy: unknown
  try {
    policy = JSON.parse(JSON.parse(rawO))
  } catch {
    throw new PolicyPinError(POLICY_PIN_CODES.MALFORMED, 'Owner policy malformed in Shared Working Memory')
  }
  return verifyPolicyObject(policy, pin)
}
