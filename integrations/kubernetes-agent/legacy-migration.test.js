import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AnalysisStore } from './analysis-store.js'
import { importLegacyHistory } from './legacy-migration.js'

const orderId = '3bbf301d-2d95-43a7-a823-0f65e350827e'
const sessionId = '4fa4575a-159c-4803-981c-92a926779fef'
const runId = '0acee53b-6258-4c83-88eb-39cdc4740090'
const time = '2026-10-20T06:00:00+00:00'
const scope = { cluster: 'fixture', namespace: 'k8sagentsystem' }
const input = {
  schema_version: '1.0', task_type: 'diagnose_and_plan', work_order_id: orderId, run_id: runId,
  attempt_count: 0, analysis_generation: 1, context_version: 1, authorized_scope: scope,
  context_snapshot: {}, supplementary_inputs: [], context_hash: 'a'.repeat(64), input_hash: 'b'.repeat(64),
}
const result = {
  schema_version: '2.0', output_version: 1, diagnosis: { summary: 'Previous analysis' },
  command_drafts: [], evidence_refs: [], plan_candidates: [],
}
const rows = [
  { type: 'format', version: 1 },
  { type: 'session', id: sessionId, order_id: orderId, scope, created_at: time },
  { type: 'run', id: runId, session_id: sessionId, input, state: 'SUCCEEDED', result,
    error_code: null, attempts: 1, created_at: time, finished_at: time },
  { type: 'message', session_id: sessionId, sequence: 1, run_id: null, role: 'user', content: 'Question', created_at: time },
  { type: 'message', session_id: sessionId, sequence: 3, run_id: runId, role: 'assistant', content: 'Answer', created_at: time },
  { type: 'end', counts: { session: 1, run: 1, message: 2 } },
]

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-legacy-test-'))
  const store = new AnalysisStore(join(root, 'analysis.sqlite'))
  const file = join(root, 'export.jsonl')
  t.after(() => {
    store.close()
    rmSync(root, { recursive: true })
  })
  return { store, file, write: values => writeFileSync(file, values.map(row => JSON.stringify(row)).join('\n') + '\n') }
}

test('preserves legacy IDs, pagination, runs and sequence when DSH continues the same work order', async t => {
  const { store, file, write } = fixture(t)
  write(rows)
  assert.deepEqual(await importLegacyHistory(store, file), rows.at(-1).counts)
  assert.deepEqual(store.get(runId).result, result)
  assert.equal(store.cancel(runId).state, 'SUCCEEDED')
  assert.equal(store.sessionView(sessionId, 3).messages[0].run_id, null)
  assert.equal(store.submit(input).session_id, sessionId)
  const next = store.submit({
    ...input, run_id: '202916a9-9905-4d04-8283-5b48edc216f7', input_hash: 'c'.repeat(64),
  })
  assert.equal(next.session_id, sessionId)
  assert.deepEqual(store.sessionView(sessionId).messages.map(row => row.sequence), [1, 3, 4, 5])
  assert.deepEqual(await importLegacyHistory(store, file), rows.at(-1).counts)
  assert.deepEqual(store.sessionView(sessionId).messages.map(row => row.sequence), [1, 3, 4, 5])
})

test('rolls back a truncated export and refuses to overwrite a current DSH account binding', async t => {
  const { store, file, write } = fixture(t)
  write(rows.slice(0, -1))
  await assert.rejects(importLegacyHistory(store, file), /incomplete export/)
  assert.equal(store.ownsSession(sessionId), false)
  const existing = store.submit(input)
  write(rows)
  await assert.rejects(importLegacyHistory(store, file), /conflicting work-order session/)
  assert.equal(store.get(runId).session_id, existing.session_id)
  assert.equal(store.sessionView(existing.session_id).messages.length, 2)
})
