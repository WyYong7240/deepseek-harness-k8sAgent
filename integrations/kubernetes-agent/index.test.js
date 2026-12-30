import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { apply } from './index.js'
import { createControlHandler, root } from './control-proxy.js'

test('registers the console API and its assets with DSH authentication', async () => {
  const routes = []
  apply({
    effect(register) {
      const result = register()
      if (result?.[Symbol.iterator]) for (const dispose of result) assert.equal(typeof dispose, 'function')
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }, { controlOrigin: 'http://127.0.0.1:38889/' })
  assert.equal(routes.find(route => route.path === root).kind, 'prefix')
  assert.ok(routes.every(route => route.auth === 'required'))
  const css = await routes.find(route => route.path.endsWith('native.css')).resource()
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
  assert.match(await css.text(), /\.k8s-main/)
})

test('forwards only workbench operations, identity, and CSRF', async () => {
  const token = 'a'.repeat(64)
  const calls = []
  const server = createServer(createControlHandler('http://127.0.0.1:38889', (url, options) => {
    calls.push({ path: url.pathname + url.search, options })
    const headers = new Headers()
    headers.append('Set-Cookie', `k8s_session=${token}; HttpOnly; Path=/api`)
    headers.append('Set-Cookie', 'dsh_session=ignored; Path=/')
    return Response.json({ ok: true }, { headers })
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const reply = await fetch(`${origin}${root}/work-orders/search?page=2`, { headers: { Cookie: `dsh_secret=hidden; k8s_session=${token}` } })
    assert.deepEqual(await reply.json(), { ok: true })
    assert.deepEqual(reply.headers.getSetCookie(), [`k8s_session=${token}; HttpOnly; Path=/api`])
    assert.equal(calls[0].path, '/api/v1/work-orders/search?page=2')
    assert.equal(calls[0].options.headers.get('Cookie'), `k8s_session=${token}`)

    const post = path => `${origin}${root}${path}`
    const control = '/work-orders/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/control'
    const payload = { method: 'POST', headers: { Origin: origin, 'X-CSRF-Token': 'test-csrf',
      'X-Internal-Service-Token': 'ignored', 'Content-Type': 'application/json' }, body: '{"reason":"reviewed"}' }
    assert.equal((await fetch(post('/root-cause-events'), payload)).status, 404)
    assert.equal((await fetch(post(control), { ...payload, headers: { ...payload.headers, Origin: 'http://127.0.0.1:1' } })).status, 403)
    assert.equal((await fetch(post(control), { ...payload, body: JSON.stringify('q'.repeat(140_000)) })).status, 413)
    assert.equal((await fetch(post(control), payload)).status, 200)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].options.headers.get('Origin'), origin)
    assert.equal(calls[1].options.headers.get('X-CSRF-Token'), 'test-csrf')
    assert.equal(calls[1].options.headers.has('X-Internal-Service-Token'), false)
    assert.deepEqual(JSON.parse(calls[1].options.body), { reason: 'reviewed' })
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('rejects invalid upstream control origins', () => {
  for (const url of ['https://example.com:38889', 'http://127.0.0.1/', 'http://user@127.0.0.1:38889',
    'http://127.0.0.1:38889/path', 'http://127.0.0.1:38889/?query=1']) {
    assert.throws(() => createControlHandler(url), /controlOrigin must be an HTTP origin/)
  }
})
