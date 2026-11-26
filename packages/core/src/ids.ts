// SPDX-License-Identifier: GPL-3.0-or-later
import { randomFillSync } from 'node:crypto'

/**
 * UUIDv7: 48-bit Unix timestamp in milliseconds followed by random bits.
 *
 * Time-ordered ids keep primary-key inserts local in the index and make
 * `ORDER BY id` a usable approximation of creation order. ADR-0003.
 */
export function uuidv7(now: number = Date.now()): string {
  const bytes = new Uint8Array(16)
  randomFillSync(bytes)

  const timestamp = BigInt(Math.trunc(now))
  bytes[0] = Number((timestamp >> 40n) & 0xffn)
  bytes[1] = Number((timestamp >> 32n) & 0xffn)
  bytes[2] = Number((timestamp >> 24n) & 0xffn)
  bytes[3] = Number((timestamp >> 16n) & 0xffn)
  bytes[4] = Number((timestamp >> 8n) & 0xffn)
  bytes[5] = Number(timestamp & 0xffn)

  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80

  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Time-ordered id with a type prefix, for rows that are read by humans. */
export function prefixedId(prefix: string, now: number = Date.now()): string {
  return `${prefix}_${uuidv7(now).replaceAll('-', '')}`
}
