/** Serve the native console's stylesheet and its scoped control-plane API. */
import { readFile } from 'node:fs/promises'
import { createControlHandler, root } from './control-proxy.js'

export const inject = ['webServer']

export function apply(ctx, config) {
  const handler = createControlHandler(config.controlOrigin ?? 'http://127.0.0.1:38889')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: root, auth: 'required', handler }),
    'kubernetes-agent.control')
  ctx.effect(function* () {
    for (const name of ['native.css', 'native-data.js', 'native-ui.js', 'native-workflow.js']) {
      yield ctx.webServer.register({
        kind: 'exact', path: `/api/kubernetes-agent/${name}`, auth: 'required',
        resource: async () => new Response(await readFile(new URL(`./${name}`, import.meta.url)), {
          headers: {
            'Content-Type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        }),
      })
    }
  }, 'kubernetes-agent.assets')
}
