// SPDX-License-Identifier: GPL-3.0-or-later
import { ApiError } from '../api/client'

/**
 * Only a rejected credential clears the saved token. Transient network and 5xx
 * startup failures keep it so the user can retry without pasting it again.
 */
export function shouldClearStoredToken(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}
