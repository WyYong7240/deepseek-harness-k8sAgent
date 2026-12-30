/** Limit both native chat and dispatcher turns in work-order Sessions. */
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'

export const inject = ['tools']

/**
 * Install the preset's tool policy before its Agents can run.
 * @param {import('@deepseek-ai/cordis').Context} ctx Preset scope.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.setRoot(new NativeToolRegistry()), 'kubernetes-agent.native-tool-registry')
  ctx.effect(() => ctx.tools.restrict({ allow: [] }), 'kubernetes-agent.restrict-work-order-tools')
}
