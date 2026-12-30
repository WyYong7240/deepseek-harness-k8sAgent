import { address, base, modes, shortId, statusLabel, timestamp } from './native-data.js'

const decisionLabels = { approve: '同意', reject: '拒绝', withdraw: '撤回申请', revoke: '撤销批准' }
const approvalLabels = { PENDING: '等待审批', APPROVED: '审批已通过', CONSUMED: '审批已用于执行', REJECTED: '已拒绝',
  WITHDRAWN: '已撤回', REVOKED: '批准已撤销', EXPIRED: '已过期', INVALIDATED: '审批已失效' }
const approvalReasons = { report_expired: '报告或审批已过期', binding_changed: '方案或校验报告已变更',
  target_drift: '目标 UID 或版本已变化', policy_changed: '审批策略已变化', identity_changed: '审批身份或权限已变化',
  control_changed: '控制模式已变化', history_inconsistent: '审批历史不一致，已暂停授权' }
const validationLabels = { QUEUED: '等待校验', RUNNING: '校验中', WAITING_DRY_RUN: '等待集群 dry-run',
  BLOCKED: '校验已阻塞', FAILED: '校验失败', PASSED: '校验通过', WITHDRAWN: '已撤回', EXPIRED: '报告已过期' }
const executionLabels = { QUEUED: '等待执行', PRECHECK: '复核执行条件', SUBMITTING: '正在提交变更',
  APPLIED: '变更已提交', UNKNOWN: '等待对账', ESCALATED: '待人工接管', REJECTED: '执行已拒绝', CANCELED: '提交前已取消' }
const workOrderActions = { trigger: '开始采集上下文', analyze: '开始分析并生成草案', 'refresh-context': '重新采集上下文',
  retry: '重新处理', reanalyze: '重新分析', cancel: '取消工单' }
const initialMessage = '基于已采集上下文分析故障，并生成首版自愈草案。'

export function createWorkflow(React) {
  const { createElement: h, useRef, useState } = React
  const button = (text, onClick, disabled = false, primary = false) => h('button', {
    type: 'button', onClick, disabled, 'data-primary': primary || undefined,
  }, text)
  const text = (label, value, onChange, options = {}) => h('label', { className: 'k8s-field' }, label,
    h(options.rows ? 'textarea' : 'input', { value, onChange: event => onChange(event.target.value), ...options }))
  const select = (label, value, onChange, options) => h('label', { className: 'k8s-field' }, label,
    h('select', { value, onChange: event => onChange(event.target.value) }, Object.entries(options).map(([id, name]) =>
      h('option', { key: id, value: id }, name))))

  function Details({ title, data }) {
    return data == null ? null : h('details', null, h('summary', null, title), h('pre', null, JSON.stringify(data, null, 2)))
  }

  function ResourceState({ resource, refresh }) {
    if (resource.status === 'failed') return h('div', { className: 'k8s-feedback', role: 'alert' },
      h('span', null, resource.failure.message), button('重试', refresh))
    if (resource.status === 'loading') return h('p', { className: 'k8s-muted', role: 'status' }, '正在载入…')
    return null
  }

  function useMutation({ request, refresh, user }) {
    const [state, setState] = useState({ busy: false, job: null, message: '', failed: false })
    const active = useRef(false)
    const unconfirmed = useRef(null)
    async function submit(job) {
      if (active.current || !job || (unconfirmed.current && job !== unconfirmed.current)) return
      active.current = true
      setState({ busy: true, job, message: '', failed: false })
      try {
        const result = await request(job.path, { body: job.body, csrf: user?.csrf_token, signal: AbortSignal.timeout(25_000) })
        unconfirmed.current = null
        setState({ busy: false, job: null, message: job.read ? '' : '操作已提交', failed: false })
        job.onSuccess?.(result)
        if (!job.read) refresh()
      } catch (error) {
        const uncertain = !job.read && (!error.status || error.status >= 500)
        unconfirmed.current = uncertain && job.retryable ? job : null
        setState({ busy: false, job: unconfirmed.current, message: uncertain ?
          (job.retryable ? '结果尚未确认，可重试同一次请求' : '结果尚未确认，请核对刷新后的工单状态') : error.message, failed: true })
        if (uncertain || error.status === 409 || error.status === 401) refresh()
      } finally { active.current = false }
    }
    function action(path, body, onSuccess) {
      return submit({ path, body, onSuccess, retryable: Boolean(body.request_id) })
    }
    const feedback = h('div', { className: 'k8s-feedback' },
      state.message && h('span', { role: state.failed ? 'alert' : 'status' }, state.message),
      state.failed && state.job && h(React.Fragment, null,
        button('重试同一次请求', () => submit(state.job)), button('刷新并关闭提示', () => {
          unconfirmed.current = null
          setState({ busy: false, job: null, message: '', failed: false })
          refresh()
        })))
    return { action, read: (path, onSuccess) => submit({ path, read: true, onSuccess }), feedback,
      disabled: state.busy || Boolean(state.job), busy: state.busy }
  }

  function Reason({ value, onChange, disabled }) {
    return text('操作原因', value, onChange, { maxLength: 1000, disabled })
  }

  function Plans({ plans = [] }) {
    if (!plans.length) return h('p', { className: 'k8s-muted' }, '暂无候选方案')
    return plans.map(plan => h('article', { key: plan.id, className: 'k8s-card' },
      h('h3', null, `v${plan.version} · ${plan.current ? '当前方案' : '历史方案'} · ${plan.accepted ? '静态通过' : '静态拒绝'}`),
      h('pre', null, plan.payload?.display_command ?? plan.payload?.candidate?.display_command ?? '—'),
      h(Details, { title: '方案、证据及校验结果', data: plan.payload })))
  }

  function Controls(props) {
    const { order, user } = props
    const [reason, setReason] = useState('')
    const [modeDraft, setMode] = useState(null)
    const mutation = useMutation(props)
    const actions = (order.allowed_actions ?? []).filter(action => workOrderActions[action])
    const mode = modeDraft?.mode ?? order.automation_mode
    const control = modeDraft?.control ?? order.control_mode
    const mayControl = user.roles.includes('operator') &&
      !['RESOLVED', 'CANCELED', 'ROLLED_BACK', 'EXECUTING', 'VERIFYING', 'CANCEL_REQUESTED'].includes(order.status)
    if (!actions.length && !mayControl) return null
    function applyAction(action) {
      const body = action === 'analyze' ? { request_id: crypto.randomUUID(), message: initialMessage, kind: 'plan' } : { reason: reason.trim() }
      mutation.action(`${base(order.id)}/${action}`, body, () => setReason(''))
    }

    return h('section', { className: 'k8s-card', 'aria-label': '工单操作' },
      h('h3', null, '工单操作'), h(Reason, { value: reason, onChange: setReason, disabled: mutation.disabled }),
      h('div', { className: 'k8s-actions' }, actions.map(action => h('button', { key: action, type: 'button',
        disabled: mutation.disabled || (action !== 'analyze' && !reason.trim()), onClick: () => applyAction(action) }, workOrderActions[action]))),
      mayControl && h('details', null, h('summary', null, '处理模式与人工接管'),
        select('自动化策略', mode, value => setMode({ mode: value, control: value === 'manual_only' ? 'manual' : control }),
          { manual_only: modes.manual_only, auto_triage: modes.auto_triage, auto_validate: modes.auto_validate, approval_required: modes.approval_required }),
        select('工单控制权', control, value => setMode({ mode, control: value }),
          mode === 'manual_only' ? { manual: '人工接管' } : { manual: '人工接管', automatic: '按自动策略继续' }),
        h('p', { className: 'k8s-muted' }, '改变处理模式会使既有校验和审批资格失效。'),
        button('保存处理模式', () => mutation.action(`${base(order.id)}/control`, {
          automation_mode: mode, control_mode: control, control_revision: order.control_revision, reason: reason.trim(),
        }, () => { setReason(''); setMode(null) }), mutation.disabled || !reason.trim() || !modeDraft)),
      mutation.feedback)
  }

  function Validation(props) {
    const { order, useResource, user, refresh } = props
    const result = useResource(address(`${base(order.id)}/validations`))
    const items = result.value?.items ?? []
    const active = items.find(item => !['WITHDRAWN', 'EXPIRED'].includes(item.status))
    const candidates = order.command_plans?.filter(plan => plan.current && plan.accepted && plan.intent === 'change') ?? []
    const operator = user.roles.includes('operator')
    const [reason, setReason] = useState('')
    const mutation = useMutation(props)
    const disabled = !reason.trim() || mutation.disabled || result.status !== 'live'
    const send = (path, fields = {}) => mutation.action(`${base(order.id)}/${path}`, {
      request_id: crypto.randomUUID(), control_revision: order.control_revision, reason: reason.trim(), ...fields,
    }, () => setReason(''))
    return h('section', { className: 'k8s-stack', 'aria-label': '候选方案校验' },
      h(ResourceState, { resource: result, refresh }), mutation.feedback,
      operator && (active || (order.status === 'PLAN_READY' && candidates.length > 0)) && h(Reason, { value: reason, onChange: setReason, disabled: mutation.disabled }),
      operator && !active && order.status === 'PLAN_READY' && candidates.map(plan =>
        h('article', { key: plan.id, className: 'k8s-card' }, h('h3', null, `候选方案 v${plan.version}`),
          h('pre', null, plan.payload?.candidate?.display_command ?? plan.payload?.display_command),
          button('提交沙箱校验', () => send(`plans/${plan.id}/validate`, { plan_version: plan.version, plan_hash: plan.plan_hash }), disabled, true))),
      items.map(item => h('article', { key: item.id, className: 'k8s-card' },
        h('h3', null, `方案 v${item.binding.plan_version} · ${validationLabels[item.status] ?? item.status}`),
        h('p', { className: 'k8s-muted' }, `${item.stage === 'sandbox' ? '沙箱' : '集群 dry-run'} · 有效至 ${timestamp(item.expires_at)}`),
        item.error_code && h('p', null, item.error_code), h(Details, { title: '校验报告与版本绑定', data: item }),
        operator && active?.id === item.id && h('div', { className: 'k8s-actions' },
          item.can_retry && !item.expired && button(item.status === 'WAITING_DRY_RUN' ? '启动集群 dry-run' : '重试当前校验',
            () => send(`validations/${item.id}/start`), disabled, true),
          button('撤回校验', () => send(`validations/${item.id}/withdraw`), disabled)))),
      result.status === 'live' && !items.length && !(operator && order.status === 'PLAN_READY' && candidates.length) &&
        h('p', { className: 'k8s-muted' }, '暂无校验记录'))
  }

  function Approvals(props) {
    const { order, useResource, refresh } = props
    const result = useResource(address(`${base(order.id)}/approvals`))
    const data = result.value
    const candidates = data?.request_candidates ?? []
    const items = data?.items ?? []
    const [reason, setReason] = useState('')
    const [compensateId, setCompensateId] = useState(null)
    const mutation = useMutation(props)
    const disabled = mutation.disabled || !reason.trim() || result.status !== 'live'
    const send = (path, fields) => mutation.action(`${base(order.id)}/${path}`, {
      request_id: crypto.randomUUID(), control_revision: data.control_revision, reason: reason.trim(), ...fields,
    }, () => { setReason(''); setCompensateId(null) })
    return h('section', { className: 'k8s-stack', 'aria-label': '方案审批' },
      h(ResourceState, { resource: result, refresh }), mutation.feedback,
      (candidates.length > 0 || items.some(item => item.allowed_actions?.length)) && h(Reason, { value: reason, onChange: setReason, disabled: mutation.disabled }),
      candidates.map(candidate => h('article', { key: candidate.validation_id, className: 'k8s-card' },
        h('h3', null, `校验通过，可申请审批 · 方案 v${candidate.plan_version}`),
        h('p', { className: 'k8s-muted' }, `报告有效至 ${timestamp(candidate.expires_at)}`),
        h(Details, { title: '查看封存目标、差异与校验绑定', data: candidate.binding }),
        candidate.allow_compensation && h('label', { className: 'k8s-check' }, h('input', { type: 'checkbox',
          checked: compensateId === candidate.validation_id, disabled: mutation.disabled,
          onChange: event => setCompensateId(event.target.checked ? candidate.validation_id : null) }),
          `授权一次恢复执行前${candidate.compensation_kind === 'restore_pre_execution_resources' ? '容器 CPU / 内存' : '副本数'}`),
        button('申请审批', () => send(`validations/${candidate.validation_id}/approvals`, {
          plan_version: candidate.plan_version, plan_hash: candidate.plan_hash, sandbox_report_id: candidate.sandbox_report_id,
          dry_run_report_id: candidate.dry_run_report_id, compensation: candidate.allow_compensation && compensateId === candidate.validation_id ?
            candidate.compensation_kind ?? 'restore_pre_execution_replicas' : 'none',
        }), disabled, true))),
      items.map(item => h('article', { key: item.id, className: 'k8s-card' },
        h('h3', null, approvalLabels[item.effective_state] ?? item.effective_state),
        h('p', { className: 'k8s-muted' }, `申请人 ${item.requester?.id ?? '—'} · 有效至 ${timestamp(item.expires_at)}`),
        item.reason && h('p', null, item.reason),
        item.invalid_reasons?.length > 0 && h('p', null, item.invalid_reasons.map(code => approvalReasons[code] ?? code).join(' · ')),
        h(Details, { title: '审阅目标、差异及完整授权', data: item.binding }),
        h(Details, { title: '原始报告与审批记录', data: { reports: item.reports, events: item.events } }),
        h('div', { className: 'k8s-actions' }, item.allowed_actions?.map(action => h('button', { key: action, type: 'button', disabled,
          onClick: () => send(`approvals/${item.id}/${action}`, { approval_binding_hash: item.binding_hash,
            plan_version: item.binding.validation_binding.plan_version, plan_hash: item.binding.validation_binding.plan_hash }) },
        decisionLabels[action] ?? action))))),
      result.status === 'live' && !candidates.length && !items.length && h('p', { className: 'k8s-muted' }, '暂无审批，先完成沙箱和集群 dry-run'))
  }

  function Execution(props) {
    const { order, user, refresh, useResource } = props
    const result = useResource(address(`${base(order.id)}/executions`))
    const data = result.value
    const [reason, setReason] = useState('')
    const [review, setReview] = useState(null)
    const [reference, setReference] = useState('')
    const mutation = useMutation(props)
    const candidates = data?.start_candidates ?? []
    const items = data?.items ?? []
    const disabled = mutation.disabled || result.status !== 'live'
    return h('section', { className: 'k8s-stack', 'aria-label': '受控执行与健康验证' },
      h(ResourceState, { resource: result, refresh }), mutation.feedback,
      data?.stop_reason && h('p', { className: 'k8s-muted' }, data.stop_reason),
      candidates.length > 0 && h('article', { className: 'k8s-card' },
        h('h3', null, '提交已审批方案'), h('p', null, '提交后将改变集群，执行服务会再次核对目标与审批。'),
        h(Reason, { value: reason, onChange: setReason, disabled }),
        candidates.map(candidate => h('button', { key: candidate.approval_id, type: 'button', disabled: disabled || !reason.trim(),
          onClick: () => mutation.action(`${base(order.id)}/approvals/${candidate.approval_id}/execute`, {
            request_id: crypto.randomUUID(), control_revision: data.control_revision,
            approval_binding_hash: candidate.approval_binding_hash, reason: reason.trim(),
          }, () => setReason('')) }, '执行已审批方案'))),
      items.map(run => h('article', { key: run.id, className: 'k8s-card' },
        h('h3', null, executionLabels[run.status] ?? run.status),
        h('p', { className: 'k8s-muted' }, `${run.target} · ${timestamp(run.created_at)}`), run.error_code && h('p', null, run.error_code),
        run.verification && h('section', { 'aria-label': '健康验证' },
          h('h4', null, `健康验证 · ${run.verification.status}`),
          h('p', null, `开始 ${timestamp(run.verification.started_at)} · 截止 ${timestamp(run.verification.deadline)} · 补偿 ${run.verification.compensation_attempts ?? 0} 次`),
          h(Details, { title: '健康结果与基线', data: run.verification })),
        h(Details, { title: '执行审计', data: run.events }),
        user.roles.includes('operator') && run.active && ['ESCALATED', 'ROLLED_BACK', 'RESOLVED'].includes(order.status) &&
          h('section', { 'aria-label': '人工恢复' }, h('h4', null, '人工恢复'),
            button('读取当前目标供核对', () => mutation.read(`${base(order.id)}/executions/${run.id}/recovery-observation`, observed => {
              setReview({ id: run.id, observed, revision: data.control_revision }); setReason(''); setReference('')
            }), disabled),
            review?.id === run.id && h(React.Fragment, null,
              h(Details, { title: '当前目标状态', data: review.observed }), h(Reason, { value: reason, onChange: setReason, disabled }),
              text('审计或处置证据引用', reference, setReference, { maxLength: 500, disabled }),
              button('记录人工处置并释放互斥', () => mutation.action(`${base(order.id)}/executions/${run.id}/release`, {
                request_id: crypto.randomUUID(), control_revision: review.revision, expected_uid: review.observed.uid,
                expected_resource_version: review.observed.resource_version, reason: reason.trim(), evidence_reference: reference.trim(),
              }, () => setReview(null)), disabled || !reason.trim() || !reference.trim()))))),
      result.status === 'live' && !items.length && !candidates.length && h('p', { className: 'k8s-muted' }, '暂无执行记录'))
  }

  return { Details, ResourceState, Controls, Plans, Validation, Approvals, Execution, useMutation, button, select, text }
}
