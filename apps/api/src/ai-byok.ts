// SPDX-License-Identifier: GPL-3.0-or-later
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * Encrypted-at-rest BYOK vault (ADR-0019). AES-256-GCM, key derived with HKDF from the deployment master
 * secret. The workspace id, owner principal id and provider are bound as AAD, so a ciphertext copied to another
 * workspace/owner row fails authentication instead of decrypting.
 */
export interface ByokContext {
  workspaceId: string
  /** `''` for the workspace-shared key. */
  ownerPrincipalId: string
  provider: string
}

export interface ByokVault {
  seal(context: ByokContext, plaintext: string): string
  open(context: ByokContext, sealed: string): string
}

export class ByokVaultError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ByokVaultError'
  }
}

const VERSION = 'v1'
const MIN_MASTER_SECRET_LENGTH = 32

function aad(context: ByokContext): Buffer {
  return Buffer.from(
    `opendkg/byok/${VERSION}|${context.workspaceId}|${context.ownerPrincipalId}|${context.provider}`,
    'utf8'
  )
}

export function createByokVault(masterSecret: string): ByokVault {
  if (masterSecret.length < MIN_MASTER_SECRET_LENGTH) {
    throw new ByokVaultError(`master secret must be at least ${MIN_MASTER_SECRET_LENGTH} characters`)
  }
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.from(masterSecret, 'utf8'), Buffer.from('opendkg-byok-salt-v1'), 'aes-256-gcm', 32)
  )

  return {
    seal(context, plaintext) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad(context))
      const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return [VERSION, iv.toString('base64url'), tag.toString('base64url'), data.toString('base64url')].join('.')
    },

    open(context, sealed) {
      const parts = sealed.split('.')
      if (parts.length !== 4 || parts[0] !== VERSION) throw new ByokVaultError('byok_decrypt_failed')
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1]!, 'base64url'))
        decipher.setAAD(aad(context))
        decipher.setAuthTag(Buffer.from(parts[2]!, 'base64url'))
        return Buffer.concat([decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final()]).toString('utf8')
      } catch {
        throw new ByokVaultError('byok_decrypt_failed')
      }
    }
  }
}

/** `OPENDKG_MASTER_SECRET`, or the first line of the file at `OPENDKG_MASTER_SECRET_FILE` (Docker/OS secret). */
export function loadMasterSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const direct = env.OPENDKG_MASTER_SECRET?.trim()
  if (direct) return direct
  const file = env.OPENDKG_MASTER_SECRET_FILE?.trim()
  if (!file) return null
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/)[0]?.trim() || null
  } catch {
    return null
  }
}
