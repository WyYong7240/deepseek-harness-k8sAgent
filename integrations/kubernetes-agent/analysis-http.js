/** Loopback HTTP adapter for KubernetesAgent's HttpAgentGateway. */
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { GatewayRequestError, uuid } from './analysis-store.js'

function send(response, status, body, extra = {}) {
  const encoded = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(encoded),
    ...extra,
  })
  response.end(encoded)
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    throw new GatewayRequestError(413, 'analysis_input_too_large')
  }
  const chunks = []
  let total = 0
  // The caller owns the connection and sends 413 before closing on an oversized body.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    total += chunk.length
    if (total > limit) throw new GatewayRequestError(413, 'analysis_input_too_large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
  } catch {
    throw new GatewayRequestError(422, 'invalid_json')
  }
}

function authorized(header, secret) {
  if (typeof header !== 'string') return false
  const bytes = Buffer.from(header)
  return bytes.length === secret.length && timingSafeEqual(bytes, secret)
}

/**
 * Create the private service listener; call listen on 127.0.0.1.
 * @param {import('./analysis-store.js').AnalysisStore} store Durable analysis queue.
 * @param {{ token: string, inputLimit: number, queueLimit: number, wake(): void, abort(id: string): void,
 *   onError(error: Error): void }} options Service credentials and runner callbacks.
 * @returns {import('node:http').Server} Unstarted server.
 */
export function createAnalysisHttp(store, options) {
  if (typeof options.token !== 'string' || options.token.trim().length < 16 ||
      !/^[\x21-\x7e]+$/.test(options.token)) {
    throw new Error('AGENT_SERVICE_INTERNAL_TOKEN must use at least 16 visible ASCII characters')
  }
  const secret = Buffer.from(options.token)
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    try {
      if (request.socket.remoteAddress !== '127.0.0.1' ||
          request.headers.host !== `127.0.0.1:${request.socket.localPort}` ||
          request.headers.origin !== undefined ||
          !authorized(request.headers['x-internal-service-token'], secret)) {
        return send(response, 401, { detail: 'invalid_service_identity' }, { Connection: 'close' })
      }
      const url = new URL(request.url, 'http://127.0.0.1')
      const parts = url.pathname.split('/')
      if (parts[1] !== 'internal' || parts[2] !== 'v1') throw new GatewayRequestError(404, 'unknown_route')
      const [, , , resource, id, action, extra] = parts
      if (resource === 'analysis-runs' && id === undefined && request.method === 'POST') {
        const receipt = store.submit(await readBody(request, options.inputLimit), options.queueLimit)
        options.wake()
        return send(response, 202, receipt)
      }
      if (resource === 'analysis-runs' && uuid.test(id ?? '') && extra === undefined) {
        if (request.method === 'GET' && action === undefined) return send(response, 200, store.get(id))
        if (request.method === 'POST' && action === 'cancel') {
          const result = store.cancel(id)
          if (result.state === 'CANCELED') options.abort(id)
          return send(response, 200, result)
        }
      }
      if (resource === 'work-order-sessions' && id === 'ensure' && action === undefined && request.method === 'POST') {
        const payload = await readBody(request, options.inputLimit)
        const sessionId = store.transaction(() => store.ensureSession(payload?.work_order_id, payload?.authorized_scope))
        return send(response, 200, {
          session_id: sessionId, work_order_id: payload.work_order_id, session_type: 'work_order',
        })
      }
      if (resource === 'sessions' && uuid.test(id ?? '') && action === undefined && request.method === 'GET') {
        const raw = url.searchParams.get('before_sequence')
        const before = raw === null ? null : Number(raw)
        if (before !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(before))) {
          throw new GatewayRequestError(422, 'invalid_message_cursor')
        }
        return send(response, 200, store.sessionView(id, before))
      }
      throw new GatewayRequestError(404, 'unknown_route')
    } catch (error) {
      if (error instanceof GatewayRequestError) {
        return send(response, error.status, { detail: error.code },
          error.status === 413 ? { Connection: 'close' } :
            error.status === 429 ? { 'Retry-After': '5' } : {})
      }
      options.onError(error)
      if (!response.destroyed) send(response, 500, { detail: 'analysis_service_failure' }, { Connection: 'close' })
    }
  })
  return server
}
