/** Bridge the authenticated DSH page to the existing local control plane. */
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

export const root = '/api/kubernetes-agent/control'
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const order = `/work-orders/${uuid}`
const reads = new RegExp(`^(?:/auth/me|/work-orders/search|/operations|/workflow-policy|/runtime-metrics|${order}(?:/(?:session|validations|approvals|executions|rollout|resource-advice|verified-revisions)|/executions/${uuid}/recovery-observation)?)$`)
const writes = new RegExp(`^(?:/auth/(?:login|logout)|/workflow-policy|/operation-policy/preview|${order}/(?:control|trigger|retry|cancel|refresh-context|reanalyze|analyze|session/messages|plans/${uuid}/validate|validations/${uuid}/(?:start|withdraw|approvals)|approvals/${uuid}/(?:approve|reject|withdraw|revoke|execute)|executions/${uuid}/release|rollout(?:/control)?))$`)
const bodyLimit = 128 * 1024

function reply(response, status, detail) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify({ detail }))
}

export function createControlHandler(controlOrigin, fetchUpstream = fetch) {
  const upstream = new URL(controlOrigin)
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || !upstream.port ||
      upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash) {
    throw new Error('controlOrigin must be an HTTP origin on 127.0.0.1 with a port')
  }

  return async (request, response) => {
    if (!['::1', '::ffff:127.0.0.1', '127.0.0.1'].includes(request.socket.remoteAddress)) {
      return reply(response, 403, 'Kubernetes 自愈控制台仅供本机访问')
    }
    const url = new URL(request.url, 'http://127.0.0.1')
    const path = url.pathname.slice(root.length)
    const writing = request.method === 'POST'
    if (!(writing ? writes : reads).test(path) || (!writing && request.method !== 'GET')) {
      return reply(response, 404, '工单接口不存在')
    }
    const headers = new Headers({ Accept: 'application/json' })
    const cookie = request.headers.cookie?.split(';').map(value => value.trim())
      .find(value => /^k8s_session=[a-f0-9]{64}$/u.test(value))
    if (cookie) headers.set('Cookie', cookie)
    let body
    if (writing) {
      const origin = request.headers.origin
      const protocol = request.socket.encrypted ? 'https:' : 'http:'
      if (!origin || origin !== `${protocol}//${request.headers.host}`) {
        request.resume()
        return reply(response, 403, '请从当前 DSH 页面提交操作')
      }
      headers.set('Origin', origin)
      if (typeof request.headers['x-csrf-token'] === 'string') headers.set('X-CSRF-Token', request.headers['x-csrf-token'])
      const chunks = []
      let length = 0
      try {
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          length += chunk.length
          if (length > bodyLimit) {
            request.resume()
            return reply(response, 413, '提交内容过长')
          }
          chunks.push(chunk)
        }
      } catch (error) {
        if (!response.destroyed) reply(response, 400, '提交未完成，请重试')
        return
      }
      if (chunks.length) {
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return reply(response, 415, '此接口仅接受 JSON 数据')
        }
        headers.set('Content-Type', 'application/json')
        body = Buffer.concat(chunks, length)
      }
    }
    const abort = new AbortController()
    const close = () => abort.abort()
    response.once('close', close)
    try {
      const result = await fetchUpstream(new URL(`/api/v1${path}${url.search}`, upstream), {
        method: request.method, headers, body, redirect: 'manual',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
      })
      if (result.status >= 300 && result.status < 400) {
        await result.body?.cancel()
        return reply(response, 502, '工单服务返回了意外的跳转')
      }
      const responseHeaders = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' }
      const cookies = result.headers.getSetCookie().filter(value => value.startsWith('k8s_session='))
      if (cookies.length) responseHeaders['Set-Cookie'] = cookies
      response.writeHead(result.status, responseHeaders)
      if (result.body) await pipeline(Readable.fromWeb(result.body), response, { signal: abort.signal })
      else response.end()
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) response.destroy()
      else reply(response, 502, '无法连接 KubernetesAgent 控制面，请检查本机服务')
    } finally {
      response.removeListener('close', close)
    }
  }
}
