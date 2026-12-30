/** Resolve console links only for existing DSH sessions bound to the named work order. */
import { uuid } from './analysis-store.js'

/**
 * Register an authenticated work-order Session lookup.
 * @param {import('@deepseek-ai/cordis').Context} ctx DSH Host context.
 * @param {import('./analysis-store.js').AnalysisStore} store Work-order binding store.
 * @returns {() => void} Route disposer.
 */
export function registerSessionRoute(ctx, store) {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kubernetes-agent/session',
    auth: 'required',
    async resource(request) {
      const params = new URL(request.url).searchParams
      const orderId = params.get('orderId') ?? ''
      const sessionId = params.get('sessionId') ?? ''
      const headers = { 'Cache-Control': 'no-store' }
      if (!uuid.test(orderId) || !uuid.test(sessionId)) {
        return Response.json({ error: 'INVALID_WORK_ORDER_LINK' }, { status: 422, headers })
      }
      if (!store.hasSessionBinding(orderId, sessionId)) {
        return Response.json({ error: 'WORK_ORDER_SESSION_NOT_FOUND' }, { status: 404, headers })
      }
      try {
        using observation = await ctx.sessionQuery.observeSession(sessionId)
        return Response.json({ sessionId: observation.header.id }, { headers })
      } catch (error) {
        if (error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
        return Response.json({ error: 'WORK_ORDER_SESSION_NOT_READY' }, { status: 409, headers })
      }
    },
  })
}
