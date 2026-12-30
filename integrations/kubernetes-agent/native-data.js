/** Client resources and requests shared by the native work-order views. */
const protocol = 'dsh-resource://kubernetes-agent'

export const statuses = {
  RECEIVED: '已接收', WAITING_MANUAL: '待人工触发', QUEUED: '等待领取', PROCESSING: '采集中',
  CONTEXT_READY: '上下文就绪', DIAGNOSING: '分析中', DIAGNOSED: '诊断完成', PLAN_READY: '草案就绪',
  SANDBOX_PASSED: '沙箱通过', DRY_RUN_PASSED: '校验通过', PENDING_APPROVAL: '待审批',
  EXECUTING: '执行中', VERIFYING: '健康验证中', CANCEL_REQUESTED: '取消中', CANCELED: '已取消',
  FAILED: '处理失败', ESCALATED: '待人工接管', RESOLVED: '已修复', ROLLED_BACK: '已回滚',
}

export const modes = {
  manual_only: '人工逐阶段', auto_triage: '自动至草案', auto_validate: '自动至校验',
  approval_required: '审批后执行', auto_execute_limited: '有限自动执行',
}

export const statusLabel = value => statuses[value] ?? value ?? '未知状态'
export const shortId = value => value?.slice(0, 8).toUpperCase() ?? '—'
export const timestamp = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
export const base = id => `/work-orders/${id}`
export const address = path => path ? `${protocol}${path}` : undefined

export function createControlClient() {
  let changed = new AbortController()

  function refresh() {
    const previous = changed
    changed = new AbortController()
    previous.abort()
  }

  async function request(path, { body, csrf, signal } = {}) {
    const headers = new Headers({ Accept: 'application/json' })
    if (csrf) headers.set('X-CSRF-Token', csrf)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const result = await fetch(new URL(`api/kubernetes-agent/control${path}`, document.baseURI), {
      cache: 'no-store', method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body), signal,
    })
    if (result.status === 401 && path === '/auth/me') return null
    const payload = await result.json().catch(() => null)
    if (result.ok) return payload
    const labels = { 401: '登录已过期，请重新登录', 403: '当前账号没有此操作的权限',
      404: '工单不存在或已不可访问', 409: '状态已变化，请刷新后重试', 422: '输入不符合要求', 429: '登录尝试过多，请稍后重试' }
    const message = typeof payload?.detail === 'string' ? payload.detail : labels[result.status] ?? '工单服务暂时不可用'
    throw Object.assign(new Error(message), { status: result.status })
  }

  async function* open(uri, { signal }) {
    const url = new URL(uri)
    const path = url.pathname + url.search
    while (!signal.aborted) {
      const update = changed.signal
      try {
        const value = await request(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(18_000)]) })
        if (signal.aborted) return
        yield { ok: true, value }
      } catch (error) {
        if (signal.aborted) return
        yield { ok: false, error: { code: 'gateway/internal', message: error.message, details: { status: error.status } } }
      }
      const wake = AbortSignal.any([signal, update, AbortSignal.timeout(document.hidden ? 20_000 : 4_000)])
      if (!wake.aborted) await new Promise(resolve => wake.addEventListener('abort', resolve, { once: true }))
    }
  }

  return { provider: { protocol: 'kubernetes-agent', open }, refresh, request }
}
