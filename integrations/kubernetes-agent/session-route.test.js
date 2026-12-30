import assert from 'node:assert/strict'
import test from 'node:test'
import { registerSessionRoute } from './session-route.js'

test('resolves only a persisted DSH session bound to the selected work order', async () => {
  const order = '3bbf301d-2d95-43a7-a823-0f65e350827e'
  const session = '4fa4575a-159c-4803-981c-92a926779fef'
  let available = false
  let observed = 0
  let released = 0
  let route
  const ctx = {
    webServer: {
      register(definition) {
        route = definition
        return () => { route = undefined }
      },
    },
    sessionQuery: {
      async observeSession(id) {
        assert.equal(id, session)
        observed++
        if (!available) throw Object.assign(new Error('Fixture is unavailable'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { header: { id }, [Symbol.dispose]() { released++ } }
      },
    },
  }
  const dispose = registerSessionRoute(ctx, {
    hasSessionBinding: (orderId, sessionId) => orderId === order && sessionId === session,
  })
  const lookup = (orderId, sessionId) => route.resource(new Request(
    `http://127.0.0.1:3081${route.path}?` + new URLSearchParams({ orderId, sessionId }),
  ))
  assert.equal(route.auth, 'required')
  assert.equal((await lookup('bad-id', session)).status, 422)
  assert.equal((await lookup(session, order)).status, 404)
  assert.equal(observed, 0)
  assert.equal((await lookup(order, session)).status, 409)
  available = true
  const response = await lookup(order, session)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { sessionId: session })
  assert.equal(released, 1)
  dispose()
  assert.equal(route, undefined)
})
