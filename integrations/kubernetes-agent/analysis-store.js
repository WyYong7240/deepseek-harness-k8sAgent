/** Durable work-order identity, queue and session projection for the existing Agent Gateway. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { DatabaseSync } from 'node:sqlite'

const bindings = ['work_order_id', 'run_id', 'attempt_count', 'analysis_generation',
  'context_version', 'context_hash', 'input_hash']

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hash = /^[a-f0-9]{64}$/

function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberAtLeast(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum
}

function validScope(scope) {
  return object(scope) && typeof scope.cluster === 'string' && scope.cluster.length > 0 &&
    scope.cluster.length <= 253 &&
    (scope.namespace == null || (typeof scope.namespace === 'string' && scope.namespace.length <= 63)) &&
    (scope.workload == null || (object(scope.workload) && typeof scope.workload.kind === 'string' &&
      scope.workload.kind.length > 0 && scope.workload.kind.length <= 64 &&
      typeof scope.workload.name === 'string' && scope.workload.name.length > 0 &&
      scope.workload.name.length <= 253))
}

/** Use stable HTTP status codes from the Agent Gateway without exposing backend errors. */
export class GatewayRequestError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

function binding(input) {
  return Object.fromEntries(bindings.map(key => [key, input[key]]))
}

function validate(input) {
  if (!object(input) || input.schema_version !== '1.0' ||
      !['diagnose_and_plan', 'discussion'].includes(input.task_type) ||
      typeof input.work_order_id !== 'string' || !uuid.test(input.work_order_id) ||
      typeof input.run_id !== 'string' || !uuid.test(input.run_id) ||
      !numberAtLeast(input.attempt_count, 0) || !numberAtLeast(input.analysis_generation, 1) ||
      !numberAtLeast(input.context_version, 1) || !validScope(input.authorized_scope) ||
      !object(input.context_snapshot) || !Array.isArray(input.supplementary_inputs) ||
      input.supplementary_inputs.length > 100 || input.supplementary_inputs.some(item => !object(item)) ||
      typeof input.context_hash !== 'string' || !hash.test(input.context_hash) ||
      typeof input.input_hash !== 'string' || !hash.test(input.input_hash)) {
    throw new GatewayRequestError(422, 'invalid_analysis_request')
  }
}

function snapshot(row) {
  return {
    session_id: row.session_id,
    binding: binding(JSON.parse(row.input)),
    state: row.state,
    result: row.result === null ? null : JSON.parse(row.result),
    error_code: row.error_code,
  }
}

function userText(input) {
  return input.supplementary_inputs.findLast(item => item.role === 'user' && typeof item.content === 'string')?.content ??
    '基于已采集上下文分析故障，并生成首版自愈草案。'
}

/**
 * Open the analysis store for one Host. The Host owns a lock for the entire store lifetime.
 * @param {string} filename SQLite file name.
 */
export class AnalysisStore {
  constructor(filename) {
    this.db = new DatabaseSync(filename)
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL UNIQUE,
        scope TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        input TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED')),
        result TEXT,
        error_code TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS runs_session_time ON runs(session_id, created_at);
      CREATE INDEX IF NOT EXISTS runs_queue ON runs(state, created_at);
      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        sequence INTEGER NOT NULL,
        run_id TEXT NOT NULL REFERENCES runs(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, sequence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS legacy_messages (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        sequence INTEGER NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, sequence)
      ) STRICT;
    `)
  }

  close() {
    this.db.close()
  }

  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  ensureSession(orderId, scope) {
    if (typeof orderId !== 'string' || !uuid.test(orderId) || (scope !== undefined && !validScope(scope))) {
      throw new GatewayRequestError(422, 'invalid_session_request')
    }
    const current = this.db.prepare('SELECT * FROM sessions WHERE order_id = ?').get(orderId)
    if (current) {
      const previous = current.scope === null ? undefined : JSON.parse(current.scope)
      if (scope && previous && (scope.cluster !== previous.cluster || scope.namespace !== previous.namespace)) {
        throw new GatewayRequestError(409, 'session_scope_conflict')
      }
      if (scope) this.db.prepare('UPDATE sessions SET scope = ? WHERE id = ?').run(JSON.stringify(scope), current.id)
      return current.id
    }
    const id = randomUUID()
    this.db.prepare('INSERT INTO sessions(id, order_id, scope, created_at) VALUES (?, ?, ?, ?)')
      .run(id, orderId, scope ? JSON.stringify(scope) : null, new Date().toISOString())
    return id
  }

  submit(input, queueLimit = 100) {
    validate(input)
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(input.run_id)
      if (existing) {
        if (!isDeepStrictEqual(JSON.parse(existing.input), input)) {
          throw new GatewayRequestError(409, 'analysis_input_conflict')
        }
        return this.receipt(existing)
      }
      const queued = this.db.prepare("SELECT count(*) AS size FROM runs WHERE state = 'QUEUED'").get()
      if (queued.size >= queueLimit) throw new GatewayRequestError(429, 'analysis_queue_full')
      const sessionId = this.ensureSession(input.work_order_id, input.authorized_scope)
      const time = new Date().toISOString()
      this.db.prepare(`INSERT INTO runs (id, session_id, input, state, created_at)
        VALUES (?, ?, ?, 'QUEUED', ?)`).run(input.run_id, sessionId, JSON.stringify(input), time)
      this.appendMessage(sessionId, input.run_id, 'system', `上下文 v${input.context_version} · ${input.context_hash}`, time)
      this.appendMessage(sessionId, input.run_id, 'user', userText(input), time)
      return { session_id: sessionId, state: 'QUEUED', binding: binding(input) }
    })
  }

  receipt(row) {
    return { session_id: row.session_id, state: row.state, binding: binding(JSON.parse(row.input)) }
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
    if (!row) throw new GatewayRequestError(404, 'unknown_analysis_run')
    return snapshot(row)
  }

  ownsSession(id) {
    return this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id) !== undefined
  }

  hasSessionBinding(orderId, sessionId) {
    return this.db.prepare('SELECT 1 FROM sessions WHERE order_id = ? AND id = ?')
      .get(orderId, sessionId) !== undefined
  }

  claim() {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT id, session_id, input FROM runs AS queued
        WHERE state = 'QUEUED' AND NOT EXISTS (
          SELECT 1 FROM runs AS active WHERE active.session_id = queued.session_id AND active.state = 'RUNNING'
        ) ORDER BY created_at, rowid LIMIT 1`).get()
      if (!row) return undefined
      this.db.prepare("UPDATE runs SET state = 'RUNNING', attempts = attempts + 1 WHERE id = ?").run(row.id)
      return { id: row.id, sessionId: row.session_id, input: JSON.parse(row.input) }
    })
  }

  settle(id, outcome) {
    return this.transaction(() => {
      const result = outcome.state === 'SUCCEEDED' ? JSON.stringify(outcome.result) : null
      const time = new Date().toISOString()
      const row = this.db.prepare(`UPDATE runs SET state = ?, result = ?, error_code = ?, finished_at = ?
        WHERE id = ? AND state = 'RUNNING' RETURNING session_id`)
        .get(outcome.state, result, outcome.errorCode ?? null, time, id)
      if (!row) return false
      if (outcome.message) this.appendMessage(row.session_id, id, 'assistant', outcome.message, time)
      return true
    })
  }

  cancel(id) {
    return this.transaction(() => {
      const previous = this.get(id)
      if (previous.state !== 'QUEUED' && previous.state !== 'RUNNING') return previous
      this.db.prepare("UPDATE runs SET state = 'CANCELED', error_code = 'canceled', finished_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id)
      return this.get(id)
    })
  }

  recoverInterrupted() {
    // An interrupted DSH turn may already be durable. Start a new run only through the control plane.
    this.db.prepare(`UPDATE runs SET state = 'FAILED', error_code = 'dsh_analysis_interrupted', finished_at = ?
      WHERE state = 'RUNNING'`).run(new Date().toISOString())
  }

  appendMessage(sessionId, runId, role, content, time) {
    this.db.prepare(`INSERT INTO messages (session_id, sequence, run_id, role, content, created_at)
      SELECT ?, max(
        coalesce((SELECT max(sequence) FROM messages WHERE session_id = ?), 0),
        coalesce((SELECT max(sequence) FROM legacy_messages WHERE session_id = ?), 0)
      ) + 1, ?, ?, ?, ?`).run(sessionId, sessionId, sessionId, runId, role, content, time)
  }

  sessionView(id, before = null) {
    const session = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id)
    if (!session) throw new GatewayRequestError(404, 'unknown_analysis_session')
    const messages = this.db.prepare(`SELECT role, content, run_id, sequence, created_at FROM messages
      WHERE session_id = ? AND (? IS NULL OR sequence < ?)
      UNION ALL SELECT role, content, run_id, sequence, created_at FROM legacy_messages
      WHERE session_id = ? AND (? IS NULL OR sequence < ?)
      ORDER BY sequence DESC LIMIT 50`).all(id, before, before, id, before, before).reverse()
    const runs = this.db.prepare(`SELECT id AS run_id, state AS status, attempts, created_at, finished_at, error_code,
      json_extract(input, '$.context_version') AS context_version,
      json_extract(result, '$.output_version') AS result_version FROM runs
      WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20`).all(id)
    return { session_id: id, session_type: 'work_order', work_order_id: session.order_id,
      created_at: session.created_at, messages, runs }
  }
}
