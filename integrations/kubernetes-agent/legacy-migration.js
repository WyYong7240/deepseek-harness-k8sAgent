/** Restore the old Agent service projections without changing work-order identifiers. */
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { uuid } from './analysis-store.js'

function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}

function isId(value) {
  return typeof value === 'string' && uuid.test(value)
}

function date(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function equalJson(stored, value) {
  return isDeepStrictEqual(stored === null ? null : JSON.parse(stored), value)
}

/**
 * Import a consistent, offline legacy export into an open DSH store.
 * @param {import('./analysis-store.js').AnalysisStore} store Store held under the Host writer lock.
 * @param {string} filename UTF-8 JSON Lines source file.
 * @returns {Promise<{session: number, run: number, message: number}>} Counts of verified records.
 */
export async function importLegacyHistory(store, filename) {
  const { db } = store
  const counts = { session: 0, run: 0, message: 0 }
  const sessionByOrder = db.prepare('SELECT id, scope, created_at FROM sessions WHERE order_id = ?')
  const insertSession = db.prepare('INSERT INTO sessions (id, order_id, scope, created_at) VALUES (?, ?, ?, ?)')
  const runById = db.prepare('SELECT * FROM runs WHERE id = ?')
  const insertRun = db.prepare(`INSERT INTO runs
    (id, session_id, input, state, result, error_code, attempts, created_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const legacyMessage = db.prepare('SELECT * FROM legacy_messages WHERE session_id = ? AND sequence = ?')
  const newMessages = db.prepare('SELECT 1 FROM messages WHERE session_id = ? LIMIT 1')
  const insertMessage = db.prepare(`INSERT INTO legacy_messages
    (session_id, sequence, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`)

  let current
  let lineNumber = 0
  let footer = false

  function restore(row) {
    if (row.type === 'session') {
      requireThat(isId(row.id) && isId(row.order_id) && date(row.created_at) &&
        (row.scope === null || (typeof row.scope?.cluster === 'string' && row.scope.cluster.length > 0)),
      'invalid session')
      const existing = sessionByOrder.get(row.order_id)
      requireThat(!existing || (existing.id === row.id && existing.created_at === row.created_at),
        'conflicting work-order session')
      if (!existing) insertSession.run(row.id, row.order_id, row.scope === null ? null : JSON.stringify(row.scope), row.created_at)
      current = { id: row.id, orderId: row.order_id }
      return
    }
    requireThat(current && row.session_id === current.id, 'unexpected session boundary')
    if (row.type === 'run') {
      requireThat(isId(row.id) && row.input?.run_id === row.id && row.input?.work_order_id === current.orderId &&
        ['SUCCEEDED', 'FAILED', 'CANCELED'].includes(row.state) &&
        (row.state === 'SUCCEEDED' ? typeof row.result?.diagnosis === 'object' : row.result === null) &&
        Number.isSafeInteger(row.attempts) && row.attempts >= 0 && date(row.created_at) &&
        (row.finished_at === null || date(row.finished_at)) &&
        (row.error_code === null ? row.state !== 'FAILED' :
          typeof row.error_code === 'string' && /^[a-z0-9_.]{1,128}$/.test(row.error_code)),
      'invalid or active analysis run')
      const existing = runById.get(row.id)
      requireThat(!existing || (existing.session_id === current.id && existing.state === row.state &&
        equalJson(existing.input, row.input) && equalJson(existing.result, row.result) &&
        existing.error_code === row.error_code && existing.attempts === row.attempts &&
        existing.created_at === row.created_at && existing.finished_at === row.finished_at), 'conflicting analysis run')
      if (!existing) insertRun.run(row.id, current.id, JSON.stringify(row.input), row.state,
        row.result === null ? null : JSON.stringify(row.result), row.error_code, row.attempts, row.created_at, row.finished_at)
      return
    }
    requireThat(row.type === 'message' && Number.isSafeInteger(row.sequence) && row.sequence > 0 &&
      (row.run_id === null || isId(row.run_id)) && ['system', 'user', 'assistant', 'tool'].includes(row.role) &&
      typeof row.content === 'string' && date(row.created_at), 'invalid historical message')
    const existing = legacyMessage.get(current.id, row.sequence)
    requireThat(!existing || (existing.run_id === row.run_id && existing.role === row.role &&
      existing.content === row.content && existing.created_at === row.created_at), 'conflicting historical message')
    if (!existing) {
      requireThat(!newMessages.get(current.id), 'work order already has DSH messages')
      insertMessage.run(current.id, row.sequence, row.run_id, row.role, row.content, row.created_at)
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const input = createReadStream(filename, { encoding: 'utf8' })
    const lines = createInterface({ input, crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        lineNumber++
        const row = JSON.parse(line)
        if (lineNumber === 1) {
          requireThat(row.type === 'format' && row.version === 1, 'unsupported export format')
        } else if (row.type === 'end') {
          requireThat(!footer && isDeepStrictEqual(row.counts, counts), 'export count mismatch')
          footer = true
        } else {
          requireThat(!footer && Object.hasOwn(counts, row.type), 'unexpected history record')
          restore(row)
          counts[row.type]++
        }
      }
    } finally {
      lines.close()
      input.destroy()
    }
    requireThat(footer, 'incomplete export')
    db.exec('COMMIT')
    return counts
  } catch (error) {
    db.exec('ROLLBACK')
    throw new Error(`Legacy history import stopped at line ${lineNumber}: ${error.message.split(':')[0]}`, { cause: error })
  }
}
