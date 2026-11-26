// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomBytes } from 'node:crypto'

/** `opd_` + 32 random bytes, URL-safe. Shown once, stored only as a hash. */
export function generateToken(): string {
  return `opd_${randomBytes(32).toString('base64url')}`
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}
