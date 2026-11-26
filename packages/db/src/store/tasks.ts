// SPDX-License-Identifier: GPL-3.0-or-later
import type { DbHandle } from '../client.js'

/**
 * Task leases are operational state, not document state: claiming a task does
 * not create a revision or move the entity version. A lease that nobody renews
 * simply expires.
 */
export interface TaskStore {
  claimLease(input: { taskId: string; principalId: string; leaseMs?: number }): Promise<boolean>
  releaseLease(input: { taskId: string; principalId: string }): Promise<boolean>
}

function createPgTaskStore(handle: Extract<DbHandle, { dialect: 'postgres' }>): TaskStore {
  const { pool } = handle

  return {
    async claimLease(input) {
      const { rowCount } = await pool.query(
        `UPDATE nodes
            SET lease_owner = $1,
                lease_expires_at = now() + ($2::int * interval '1 millisecond')
          WHERE id = $3
            AND type = 'task'
            AND deleted_at IS NULL
            AND (lease_owner IS NULL OR lease_expires_at <= now())`,
        [input.principalId, input.leaseMs ?? 900_000, input.taskId]
      )
      return (rowCount ?? 0) > 0
    },

    async releaseLease(input) {
      const { rowCount } = await pool.query(
        `UPDATE nodes SET lease_owner = NULL, lease_expires_at = NULL
          WHERE id = $1 AND lease_owner = $2`,
        [input.taskId, input.principalId]
      )
      return (rowCount ?? 0) > 0
    }
  }
}

function createSqliteTaskStore(handle: Extract<DbHandle, { dialect: 'sqlite' }>): TaskStore {
  const { raw } = handle
  const now = () => new Date().toISOString()

  return {
    async claimLease(input) {
      const expires = new Date(Date.now() + (input.leaseMs ?? 900_000)).toISOString()
      const info = raw
        .prepare(
          `UPDATE nodes
              SET lease_owner = ?, lease_expires_at = ?
            WHERE id = ?
              AND type = 'task'
              AND deleted_at IS NULL
              AND (lease_owner IS NULL OR lease_expires_at <= ?)`
        )
        .run(input.principalId, expires, input.taskId, now())
      return info.changes > 0
    },

    async releaseLease(input) {
      const info = raw
        .prepare('UPDATE nodes SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND lease_owner = ?')
        .run(input.taskId, input.principalId)
      return info.changes > 0
    }
  }
}

export function createTaskStore(handle: DbHandle): TaskStore {
  return handle.dialect === 'sqlite' ? createSqliteTaskStore(handle) : createPgTaskStore(handle)
}
