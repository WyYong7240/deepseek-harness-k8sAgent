/** Hosts KubernetesAgent's original Agent Gateway beside the DSH Web application. */
import { once } from 'node:events'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { AnalysisStore } from './analysis-store.js'
import { createAnalysisHttp } from './analysis-http.js'
import { createDshAnalysis, workOrderPreset } from './dsh-analysis.js'
import { registerSessionRoute } from './session-route.js'

export const inject = ['agents', 'agentPresets', 'tools', 'sessions', 'sessionQuery', 'sessionTitle', 'webServer']

/**
 * Open the local authenticated dispatcher listener and coordinate one DSH analysis turn at a time.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {{ port: number, cwd: string, provider: string, model: string, simulated?: boolean, inputLimit: number, queueLimit: number, runTimeoutMs?: number }} config Agent Gateway settings.
 */
export async function apply(ctx, config) {
  const runTimeoutMs = config.runTimeoutMs ?? 540_000
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
      typeof config.cwd !== 'string' || !config.cwd.trim() ||
      typeof config.provider !== 'string' || !config.provider.trim() ||
      typeof config.model !== 'string' || !config.model.trim() ||
      (config.simulated !== undefined && typeof config.simulated !== 'boolean') ||
      !Number.isSafeInteger(config.inputLimit) || config.inputLimit < 1024 ||
      !Number.isSafeInteger(config.queueLimit) || config.queueLimit < 1 ||
      !Number.isSafeInteger(runTimeoutMs) || runTimeoutMs < 1 || runTimeoutMs > 2_147_483_647) {
    throw new Error('A port, work directory, model route, queue limits and a positive run timeout are required')
  }
  const cwd = realpathSync(resolve(fileURLToPath(new URL('../../', import.meta.url)), config.cwd))
  if (!statSync(cwd).isDirectory()) throw new Error('Analysis cwd must be a directory')

  await ctx.effect(async () => {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    if (!isAbsolute(home)) throw new Error('Set an absolute DSH_HOME before starting the analysis plugin')
    const root = join(home, 'kubernetes-agent')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const owner = new DatabaseSync(join(root, 'owner.sqlite'))
    let store
    let server
    let disposeGuard
    let disposeRoute
    let disposePreset
    let running
    let needsDrain = false
    let controller
    let runId
    let closed = false
    const driver = createDshAnalysis(ctx, { ...config, cwd })
    const report = () => ctx.logger.error('KubernetesAgent analysis gateway failed. Check DSH session persistence and the configured model.')

    async function drain() {
      while (!closed) {
        const job = store.claim()
        if (!job) return
        runId = job.id
        controller = new AbortController()
        const deadline = AbortSignal.timeout(runTimeoutMs)
        const signal = AbortSignal.any([controller.signal, deadline])
        try {
          const outcome = await driver.run(job, signal)
          signal.throwIfAborted()
          store.settle(job.id, outcome)
        } catch (error) {
          const timedOut = deadline.aborted && signal.reason === deadline.reason
          if (!signal.aborted) report(error)
          store.settle(job.id, {
            state: signal.aborted && !timedOut ? 'CANCELED' : 'FAILED',
            errorCode: timedOut ? 'dsh_analysis_timeout' : signal.aborted ? 'dsh_analysis_canceled' : 'dsh_analysis_failed',
          })
        } finally {
          controller = undefined
          runId = undefined
        }
      }
    }

    function wake() {
      if (closed) return
      if (running) {
        needsDrain = true
        return
      }
      needsDrain = false
      running = Promise.resolve().then(drain).catch(report).finally(() => {
        running = undefined
        if (needsDrain) wake()
      })
    }

    async function dispose() {
      closed = true
      disposeRoute?.()
      controller?.abort()
      const closing = server?.listening ?
        new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : undefined
      try {
        await Promise.all([running, closing])
        await driver.close()
      } finally {
        try {
          await disposePreset?.()
        } finally {
          disposeGuard?.()
          store?.close()
          owner.close()
        }
      }
    }

    try {
      // This connection holds a crash-released exclusive writer lock separate from queue transactions.
      owner.exec('BEGIN IMMEDIATE')
      store = new AnalysisStore(join(root, 'analysis.sqlite'))
      disposePreset = await ctx.agentPresets.register({
        id: workOrderPreset,
        name: 'Kubernetes 工单',
        description: '诊断故障、解释证据和审阅 KubernetesAgent 工单。',
        plugins: [{
          name: new URL('../../packages/preset/persona/lib/index.js', import.meta.url).href,
          config: {
            prefix: '你是 KubernetesAgent 工单诊断助手。区分证据和推断，向用户解释当前工单。修复候选必须经过控制面校验和人工审批。你不能声称已执行操作或观察到未提供的集群事实。',
            includeRuntimeContext: false,
          },
        }, { name: new URL('./work-order-tools.js', import.meta.url).href }],
      })
      disposeGuard = ctx.tools.guard(execution => {
        const id = execution.agent?.session.id
        if (id && store.ownsSession(id) && execution.name !== 'submit_kubernetes_analysis') {
          return {
            reason: 'Kubernetes work-order Sessions can only submit analysis candidates.',
            info: { name: 'KubernetesAnalysisToolError', code: 'KUBERNETES_ANALYSIS_TOOL_DENIED' },
          }
        }
      })
      store.recoverInterrupted()
      disposeRoute = registerSessionRoute(ctx, store)
      server = createAnalysisHttp(store, {
        token: process.env.AGENT_SERVICE_INTERNAL_TOKEN,
        inputLimit: config.inputLimit,
        queueLimit: config.queueLimit,
        wake,
        abort(id) {
          if (id === runId) controller?.abort()
        },
        onError: report,
      })
      server.listen(config.port, '127.0.0.1')
      await once(server, 'listening')
      wake()
      return dispose
    } catch (error) {
      await dispose()
      throw error
    }
  }, 'kubernetes-agent.analysis')
}
