import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { AnalysisStore } from './analysis-store.js'
import { createAnalysisHttp } from './analysis-http.js'

const order = '3bbf301d-2d95-43a7-a823-0f65e350827e'
const firstRun = '4fa4575a-159c-4803-981c-92a926779fef'
const secondRun = '0acee53b-6258-4c83-88eb-39cdc4740090'
const input = {
  schema_version: '1.0',
  task_type: 'diagnose_and_plan',
  work_order_id: order,
  run_id: firstRun,
  attempt_count: 0,
  analysis_generation: 1,
  context_version: 1,
  authorized_scope: { cluster: 'fixture', namespace: 'example', workload: null },
  context_snapshot: { evidence: [] },
  supplementary_inputs: [],
  context_hash: 'a'.repeat(64),
  input_hash: 'b'.repeat(64),
}
const result = {
  schema_version: '1.0',
  output_version: 1,
  diagnosis: { summary: 'Fixture diagnosis.' },
  command_drafts: [],
  evidence_refs: [],
  plan_candidates: [],
}

test('preserves the dispatcher receipt, session history and cancel fencing over HTTP', async t => {
  const store = new AnalysisStore(':memory:')
  const token = 'fixture-token-for-http-test'
  const canceled = []
  const errors = []
  const server = createAnalysisHttp(store, {
    token, inputLimit: 2048, queueLimit: 1,
    wake() {},
    abort(id) { canceled.push(id) },
    onError(error) { errors.push(error) },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    store.close()
  })
  const origin = `http://127.0.0.1:${server.address().port}/internal/v1/`
  const headers = { 'X-Internal-Service-Token': token, 'Content-Type': 'application/json' }
  const post = (path, body) => fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) })
  const get = path => fetch(origin + path, { headers })

  assert.equal((await fetch(origin + 'analysis-runs')).status, 401)
  assert.equal((await fetch(origin + 'analysis-runs', { headers: { ...headers, Origin: 'https://example.com' } })).status, 401)
  assert.equal((await post('analysis-runs', { context_snapshot: { content: 'x'.repeat(4096) } })).status, 413)
  assert.equal((await post('analysis-runs', { ...input, context_version: 0 })).status, 422)
  assert.equal((await post('work-order-sessions/ensure/extra', { work_order_id: order })).status, 404)
  const ensured = await (await post('work-order-sessions/ensure', {
    work_order_id: order, authorized_scope: input.authorized_scope,
  })).json()
  const submitted = await post('analysis-runs', input)
  assert.equal(submitted.status, 202)
  const receipt = await submitted.json()
  assert.equal(receipt.session_id, ensured.session_id)
  assert.equal(receipt.state, 'QUEUED')
  assert.equal(receipt.binding.input_hash, input.input_hash)
  assert.deepEqual(await (await post('analysis-runs', input)).json(), receipt)
  assert.equal((await post('analysis-runs', { ...input, context_version: 2 })).status, 409)
  assert.equal((await post('analysis-runs', { ...input, run_id: secondRun })).status, 429)
  assert.equal(store.claim().id, firstRun)
  assert.equal((await (await get('analysis-runs/' + firstRun)).json()).state, 'RUNNING')
  assert.equal((await post('analysis-runs', { ...input, run_id: secondRun })).status, 202)
  assert.equal(store.claim(), undefined)
  assert.equal(store.settle(firstRun, { state: 'SUCCEEDED', result, message: 'Fixture diagnosis.' }), true)
  assert.deepEqual((await (await get('analysis-runs/' + firstRun)).json()).result, result)
  assert.equal(store.claim().id, secondRun)
  assert.equal((await (await post(`analysis-runs/${secondRun}/cancel`)).json()).state, 'CANCELED')
  assert.deepEqual(canceled, [secondRun])
  assert.equal(store.settle(secondRun, { state: 'SUCCEEDED', result }), false)
  assert.equal((await (await post(`analysis-runs/${firstRun}/cancel`)).json()).state, 'SUCCEEDED')
  const history = await (await get(`sessions/${receipt.session_id}?before_sequence=4`)).json()
  assert.deepEqual(history.messages.map(message => message.role), ['system', 'user', 'system'])
  assert.equal(history.runs.length, 2)
  assert.equal((await get(`sessions/${receipt.session_id}?before_sequence=0`)).status, 422)
  assert.deepEqual(errors, [])
})

test('reopens a persisted queue and fences an interrupted DSH analysis', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-k8s-store-'))
  const filename = join(dir, 'runs.sqlite')
  try {
    const first = new AnalysisStore(filename)
    try {
      first.submit(input)
      first.claim()
      first.submit({ ...input, run_id: secondRun })
    } finally {
      first.close()
    }
    const next = new AnalysisStore(filename)
    try {
      next.recoverInterrupted()
      assert.equal(next.get(firstRun).error_code, 'dsh_analysis_interrupted')
      assert.equal(next.get(secondRun).state, 'QUEUED')
      assert.equal(next.get(firstRun).session_id, next.get(secondRun).session_id)
      assert.equal(next.claim().id, secondRun)
    } finally {
      next.close()
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})
