// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { canonicalJson } from './jcs.js'

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Content address of a document body. */
export function contentHash(text: string): string {
  return `sha256:${sha256Hex(text)}`
}

/** Stable identity of any JSON value, independent of key order. */
export function canonicalDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`
}
