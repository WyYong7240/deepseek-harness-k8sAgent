import { address, base, modes, shortId, statusLabel, statuses, timestamp } from './native-data.js'
import { createWorkflow } from './native-workflow.js'

const tabs = { overview: '概览', conversation: '诊断与方案', validation: '校验', approvals: '审批',
  execution: '执行与恢复', rollout: '分批与资源', audit: '审计' }
const pageSize = 25

export function createConsole(React) {
  const { createElement: h, Fragment, useState } = React
  const { Details, ResourceState, Controls, Plans, Validation, Approvals, Execution, useMutation, button, select, text } = createWorkflow(React)

  function Login(props) {
    const [username, setUsername] = useState('')
    const [password, setPassword] = useState('')
    const mutation = useMutation(props)
    return h('form', { className: 'k8s-card k8s-login', onSubmit: event => {
      event.preventDefault()
      if (!mutation.disabled && username.trim() && password) {
        mutation.action('/auth/login', { username: username.trim(), password }, () => setPassword(''))
      }
    } }, h('h2', null, '登录 KubernetesAgent'),
    text('账号', username, setUsername, { autoComplete: 'username', maxLength: 128, required: true }),
    text('密码', password, setPassword, { type: 'password', autoComplete: 'current-password', maxLength: 256, required: true }),
    h('button', { type: 'submit', 'data-primary': true, disabled: mutation.disabled || !username.trim() || !password },
      mutation.busy ? '正在登录…' : '登录'), mutation.feedback)
  }

  function Sidebar(props) {
    const { wide, useResource, useStore, actions, refresh, closeDrawer } = props
    const selection = useStore(state => state)
    const auth = useResource(address('/auth/me'))
    const query = new URLSearchParams({ page: String(selection.page), page_size: String(pageSize) })
    if (selection.status) query.set('status', selection.status)
    if (selection.source) query.set('source', selection.source)
    const list = useResource(auth.value && wide ? address(`/work-orders/search?${query}`) : '')
    const [source, setSource] = useState(selection.source)
    if (!wide) return null
    const items = list.value?.items ?? []
    const count = list.value?.total ?? 0
    return h('section', { className: 'k8s-scope k8s-sidebar', 'aria-label': '工单栏' },
      h('div', { className: 'k8s-section-head' }, h('h2', null, '工单'), button('刷新', refresh)),
      !auth.value && h('p', { className: 'k8s-muted' }, '登录后查看工单'),
      auth.value && h(Fragment, null,
        select('工单状态', selection.status, value => actions.filter('status', value), { '': '全部状态', ...statuses }),
        h('form', { className: 'k8s-filter', onSubmit: event => { event.preventDefault(); actions.filter('source', source.trim()) } },
          text('事件来源', source, setSource, { placeholder: '全部来源', maxLength: 64 }), h('button', { type: 'submit' }, '筛选')),
        h(ResourceState, { resource: list, refresh }),
        list.status === 'live' && !items.length && h('p', { className: 'k8s-muted' }, '此筛选条件下暂无工单'),
        h('ul', { className: 'k8s-order-list' }, items.map(item => h('li', { key: item.id }, h('button', {
          type: 'button', className: 'k8s-order-row', 'aria-current': selection.id === item.id ? 'true' : undefined,
          onClick: () => { actions.select(item.id); closeDrawer?.() },
        }, h('span', { className: 'k8s-order-title' }, item.root_cause_summary || item.scope?.workload?.name || `工单 ${shortId(item.id)}`),
        h('span', { className: 'k8s-order-meta' }, `${statusLabel(item.status)} · ${item.scope?.namespace || shortId(item.id)}`))))),
        count > pageSize && h('div', { className: 'k8s-section-head' },
          button('上一页', () => actions.page(selection.page - 1), selection.page <= 1),
          h('span', { className: 'k8s-muted' }, `${selection.page} / ${Math.ceil(count / pageSize)}`),
          button('下一页', () => actions.page(selection.page + 1), selection.page * pageSize >= count))))
  }

  function Overview(props) {
    const { order } = props
    const context = order.context
    const current = order.root_cause_events?.[0]
    const evidence = context?.evidence ?? []
    return h(Fragment, null,
      h('article', { className: 'k8s-card' }, h('h3', null, '故障信息'),
        h('dl', { className: 'k8s-facts' },
          h('dt', null, '工单 ID'), h('dd', null, order.id), h('dt', null, '事件来源'), h('dd', null, current?.source ?? '—'),
          h('dt', null, '处理策略'), h('dd', null, modes[order.automation_mode] ?? order.automation_mode),
          h('dt', null, '创建时间'), h('dd', null, timestamp(order.created_at)),
          h('dt', null, '更新时间'), h('dd', null, timestamp(order.updated_at))),
        order.last_error_code && h('p', { role: 'status' }, `最近错误 · ${order.last_error_code}`),
        current && h(Details, { title: '根因事件', data: current })),
      h(Controls, props),
      h('article', { className: 'k8s-card' }, h('h3', null, context ? `故障证据 · v${context.version}` : '故障证据'),
        context ? h(Fragment, null, h('p', { className: 'k8s-muted' },
          [context.cluster, context.namespace, context.workload?.name, timestamp(context.collected_at)].filter(Boolean).join(' · ')),
        evidence.length > 0 && h('ul', null, evidence.map(item => h('li', { key: item.id },
          `${item.operation} · ${item.status}${item.summary ? ` · ${item.summary}` : ''}`))),
        h(Details, { title: '采集数据与错误', data: { payload: context.payload, errors: context.errors } })) :
          h('p', { className: 'k8s-muted' }, '尚未采集上下文')))
  }

  function Conversation(props) {
    const { order, user, useResource, refresh, openSession } = props
    const result = useResource(order.context ? address(`${base(order.id)}/session`) : '')
    const session = result.value
    const [older, setOlder] = useState([])
    const [message, setMessage] = useState('')
    const [error, setError] = useState('')
    const [opening, setOpening] = useState(false)
    const mutation = useMutation(props)
    const active = ['PENDING', 'SUBMITTED'].includes(order.analysis_request?.status)
    const submit = (kind, initial = false) => mutation.action(`${base(order.id)}/${initial ? 'analyze' : 'session/messages'}`, {
      request_id: crypto.randomUUID(), kind,
      message: initial ? '基于已采集上下文分析故障，并生成首版自愈草案。' : message.trim(),
    }, () => setMessage(''))
    const operator = user.roles.includes('operator')
    const discussion = operator && ['DIAGNOSED', 'PLAN_READY', 'SANDBOX_PASSED', 'DRY_RUN_PASSED', 'PENDING_APPROVAL'].includes(order.status)
    const planning = ['DIAGNOSED', 'PLAN_READY'].includes(order.status)
    const messages = [...new Map([...older, ...session?.messages ?? []].map(item => [item.sequence, item])).values()]
      .sort((left, right) => left.sequence - right.sequence)
    const analysis = order.analysis_request?.result?.diagnosis
    return h('section', { className: 'k8s-stack', 'aria-label': '工单诊断与方案' },
      h(ResourceState, { resource: result, refresh }), mutation.feedback,
      error && h('p', { role: 'alert' }, error),
      active && h('p', { role: 'status' }, 'DSH 正在处理工单…'),
      analysis && h('article', { className: 'k8s-card' }, h('h3', null, '最新诊断'), h('p', null, analysis.summary),
        h('p', { className: 'k8s-muted' }, `Pod ${analysis.observations?.pods ?? '—'} · 事件 ${analysis.observations?.events ?? '—'}`),
        h(Details, { title: '诊断依据与未确认信息', data: analysis })),
      !order.context && h('p', { className: 'k8s-muted' }, '采集上下文后可开始诊断'),
      session?.agent_session_id && button('在 DSH 对话中打开', async () => {
        setOpening(true); setError('')
        try { await openSession(order.id, session.agent_session_id) }
        catch (failure) { setError(failure.message) }
        finally { setOpening(false) }
      }, opening),
      messages[0]?.sequence > 1 && button('加载更早消息', () => mutation.read(`${base(order.id)}/session?before_sequence=${messages[0].sequence}`,
        page => setOlder(previous => [...page.messages, ...previous])), mutation.disabled),
      messages.map(item => h('article', { key: item.sequence, className: 'k8s-card k8s-message', 'data-from': item.role },
        h('p', { className: 'k8s-muted' }, `${item.role === 'user' ? '你' : item.role === 'assistant' ? 'DSH' : '工单记录'} · ${timestamp(item.created_at)}`),
        h('p', { className: 'k8s-message-text' }, item.content))),
      operator && order.status === 'CONTEXT_READY' && !active && button('开始分析并生成草案', () => submit('plan', true), mutation.disabled, true),
      discussion && h('form', { className: 'k8s-card', onSubmit: event => {
        event.preventDefault(); if (!active && !mutation.disabled && message.trim()) submit('auto')
      } }, text('跟进问题或补充证据', message, setMessage, {
        rows: 3, maxLength: 8000, disabled: active || mutation.disabled,
        onKeyDown: event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          if (message.trim()) submit('auto')
        },
      }),
      h('div', { className: 'k8s-actions' }, h('button', { type: 'submit', 'data-primary': true,
        disabled: active || mutation.disabled || !message.trim() }, '发送给 DSH'),
      planning && button('生成新版草案', () => submit('plan'), active || mutation.disabled || !message.trim()))),
      h(Details, { title: '分析运行记录', data: session?.runs }), h(Plans, { plans: order.command_plans }))
  }

  function Rollout(props) {
    const { order, user, useResource, refresh, actions } = props
    const rolloutResult = useResource(address(`${base(order.id)}/rollout`))
    const advice = useResource(address(`${base(order.id)}/resource-advice`))
    const revisions = useResource(address(`${base(order.id)}/verified-revisions`))
    const rollout = rolloutResult.value?.rollout
    const [reason, setReason] = useState('')
    const [ids, setIds] = useState('')
    const [batch, setBatch] = useState('1')
    const [concurrent, setConcurrent] = useState('1')
    const mutation = useMutation(props)
    const operator = user.roles.includes('operator')
    const disabled = !reason.trim() || mutation.disabled || rolloutResult.status !== 'live'
    const goodLimits = Number.isInteger(Number(batch)) && Number(batch) >= 1 && Number(batch) <= 10 &&
      Number.isInteger(Number(concurrent)) && Number(concurrent) >= 1 && Number(concurrent) <= Number(batch)
    return h('section', { className: 'k8s-stack', 'aria-label': '服务分批与资源建议' },
      h(ResourceState, { resource: rolloutResult, refresh }), mutation.feedback,
      h('article', { className: 'k8s-card' }, h('h3', null, '服务分批'),
        rollout ? h(Fragment, null,
          h('p', null, `${{ RUNNING: '进行中', PAUSED: '已暂停', BLOCKED: '后续批次已阻止', COMPLETE: '全部通过' }[rollout.status] ?? rollout.status} · 每批 ${rollout.batch_size} 项 · 最大并发 ${rollout.max_concurrent}`),
          h('ol', null, rollout.items?.map(item => h('li', { key: item.order_id }, `第 ${item.batch + 1} 批 · `,
            button(rollout.targets?.[item.position]?.name ?? shortId(item.order_id), () => actions.select(item.order_id)),
            ` · ${item.healthy ? '健康通过' : item.failed ? '异常' : statusLabel(item.order_status)}`)))) :
          h('p', { className: 'k8s-muted' }, '暂无分批计划'),
        operator && (!rollout || ['RUNNING', 'PAUSED'].includes(rollout.status)) && h(Fragment, null,
          !rollout && h(Fragment, null, text('其他工单 ID', ids, setIds, { rows: 2, placeholder: '逗号或空格分隔' }),
            text('每批项数', batch, setBatch, { type: 'number', min: 1, max: 10 }),
            text('最大并发', concurrent, setConcurrent, { type: 'number', min: 1, max: Number(batch) })),
          text('操作原因', reason, setReason, { maxLength: 1000 }),
          rollout ? button(rollout.status === 'PAUSED' ? '恢复分批' : '暂停新启动', () => mutation.action(`${base(order.id)}/rollout/control`, {
            action: rollout.status === 'PAUSED' ? 'resume' : 'pause', reason: reason.trim(), revision: rollout.revision,
          }, () => setReason('')), disabled) : button('建立分批计划', () => mutation.action(`${base(order.id)}/rollout`, {
            request_id: crypto.randomUUID(), order_ids: [...new Set([order.id, ...ids.split(/[\s,，]+/u).filter(Boolean)])],
            batch_size: Number(batch), max_concurrent: Number(concurrent), reason: reason.trim(),
          }, () => setReason('')), disabled || !goodLimits, true))),
      h('article', { className: 'k8s-card' }, h('h3', null, 'CPU / 内存建议'), h(ResourceState, { resource: advice, refresh }),
        advice.value?.status === 'insufficient_evidence' && h('p', null, '证据不足，可在允许时重新采集上下文'),
        advice.value?.items?.map(item => h('section', { key: item.container }, h('h4', null, item.container),
          item.reason && h('p', { className: 'k8s-muted' }, item.reason),
          item.proposed && h('table', { className: 'k8s-resource-table' }, h('thead', null, h('tr', null,
            ['字段', '当前', '建议'].map(name => h('th', { key: name, scope: 'col' }, name)))),
          h('tbody', null, ['requests', 'limits'].flatMap(group => ['cpu', 'memory'].map(resource =>
            h('tr', { key: `${group}.${resource}` }, h('th', { scope: 'row' }, `${group}.${resource}`),
              h('td', null, item.current?.[group]?.[resource] ?? '未设置'), h('td', null, item.proposed[group]?.[resource] ?? '—')))))),
          h(Details, { title: '观测依据', data: item.evidence }))),
        advice.value && h(Details, { title: '来源和限制', data: { context: advice.value.context, limitations: advice.value.limitations, method: advice.value.method } })),
      h('article', { className: 'k8s-card' }, h('h3', null, '已验证的回退版本'), h(ResourceState, { resource: revisions, refresh }),
        revisions.value?.notice && h('p', null, revisions.value.notice),
        revisions.status === 'live' && !revisions.value?.items?.length && h('p', { className: 'k8s-muted' }, '暂无可选历史版本'),
        revisions.value?.items?.map(item => h(Details, { key: item.verification_id,
          title: `Revision ${item.revision} · ${timestamp(item.verified_at)}`, data: item }))))
  }

  function Audit({ order }) {
    return h('section', { className: 'k8s-stack', 'aria-label': '工单审计' },
      order.audit_events?.length ? order.audit_events.map(item => h('article', { className: 'k8s-card', key: item.id },
        h('h3', null, item.event_type), h('p', { className: 'k8s-muted' },
          `${timestamp(item.created_at)} · ${item.actor_id ?? item.actor_type}${item.to_status ? ` · ${statusLabel(item.to_status)}` : ''}`),
        h(Details, { title: '审计详情', data: item.details }))) : h('p', { className: 'k8s-muted' }, '暂无审计记录'))
  }

  function Policy(props) {
    const { useResource, refresh } = props
    const policy = useResource(address('/workflow-policy'))
    const [draft, setDraft] = useState(null)
    const [error, setError] = useState('')
    const mutation = useMutation(props)
    const current = draft ?? (policy.value && {
      revision: policy.value.revision, default_mode: policy.value.default_mode,
      sources: JSON.stringify(policy.value.sources, null, 2), reason: '',
    })
    const change = (key, value) => setDraft({ ...current, [key]: value })
    return h('article', { className: 'k8s-card' }, h('h3', null, '新工单默认处理策略'),
      h(ResourceState, { resource: policy, refresh }), mutation.feedback, error && h('p', { role: 'alert' }, error),
      current && h(Fragment, null, select('系统默认', current.default_mode, value => change('default_mode', value),
        { manual_only: modes.manual_only, auto_triage: modes.auto_triage }),
      text('按来源配置（JSON）', current.sources, value => change('sources', value), { rows: 4, spellCheck: false }),
      text('变更原因', current.reason, value => change('reason', value), { maxLength: 1000 }),
      button('保存策略', () => {
        try {
          const sources = JSON.parse(current.sources)
          if (!sources || Array.isArray(sources) || typeof sources !== 'object') throw new Error('需要一个 JSON 对象')
          setError('')
          mutation.action('/workflow-policy', { ...current, sources, reason: current.reason.trim() }, () => setDraft(null))
        } catch (failure) { setError(failure.message) }
      }, mutation.disabled || !current.reason.trim() || policy.status !== 'live')))
  }

  function Operations(props) {
    const { user, useResource, refresh } = props
    const catalog = useResource(address('/operations'))
    const [draft, setDraft] = useState(null)
    const [preview, setPreview] = useState(null)
    const mutation = useMutation(props)
    const source = draft ?? (catalog.value?.policy_draft ? JSON.stringify(catalog.value.policy_draft, null, 2) : '')
    function exportPolicy() {
      const url = URL.createObjectURL(new Blob([JSON.stringify(preview.policy, null, 2) + '\n'], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'operation-policy.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
    return h('section', { className: 'k8s-stack', 'aria-label': '修复动作' },
      h(ResourceState, { resource: catalog, refresh }), mutation.feedback,
      catalog.value && h('article', { className: 'k8s-card' }, h('h3', null, '可用修复动作'),
        h('p', { className: 'k8s-muted' }, `策略 ${catalog.value.policy_version} · ${catalog.value.execution_enabled ? '受控执行已配置' : '执行未启用'}`),
        catalog.value.items?.map(item => h(Details, { key: item.operation_id,
          title: `${item.title} · ${item.enabled ? '已启用' : '已禁用'}`, data: item }))),
      catalog.value && user.roles.includes('admin') && h('article', { className: 'k8s-card' }, h('h3', null, '预览操作策略'),
        text('策略草稿', source, value => { setDraft(value); setPreview(null) }, { rows: 7, spellCheck: false, disabled: mutation.disabled }),
        button('预览验证', () => mutation.action('/operation-policy/preview', { policy_text: source }, setPreview), mutation.disabled || !source.trim()),
        preview?.valid && button('导出已验证的策略草稿', exportPolicy),
        h(Details, { title: '策略预览结果', data: preview })),
      user.roles.includes('admin') && h(Policy, props))
  }

  function Account(props) {
    const mutation = useMutation(props)
    return h('div', { className: 'k8s-account' }, h('span', { className: 'k8s-muted' }, props.user.user_id),
      props.user.mode !== 'development' && button('退出登录', () => mutation.action('/auth/logout', {}, () => props.actions.select(null)), mutation.disabled),
      mutation.feedback)
  }

  function Main(props) {
    const { useResource, useStore, actions, refresh, t } = props
    const selection = useStore(state => state)
    const auth = useResource(address('/auth/me'))
    const user = auth.value
    const resource = useResource(user && selection.id && selection.tab !== 'operations' ? address(base(selection.id)) : '')
    const order = resource.value
    const components = { overview: Overview, conversation: Conversation, validation: Validation,
      approvals: Approvals, execution: Execution, rollout: Rollout, audit: Audit }
    const Detail = components[selection.tab] ?? Overview
    return h('main', { className: 'k8s-scope k8s-main', 'aria-label': 'Kubernetes 自愈工作台' }, h('div', { className: 'k8s-content' },
      h('header', { className: 'k8s-main-head' }, h('div', null, h('h1', null, t('title')),
        user && h('p', { className: 'k8s-muted' }, selection.tab === 'operations' ? '操作目录与策略' : '工单控制台')),
      h('div', { className: 'k8s-actions' }, user && button(selection.tab === 'operations' ? '返回工单' : '修复动作',
        () => actions.tab(selection.tab === 'operations' ? 'overview' : 'operations')),
      user && h(Account, { ...props, user }), button('返回普通会话', props.leave))),
      h(ResourceState, { resource: auth, refresh }),
      !user && auth.status === 'live' && h(Login, props),
      user && selection.tab === 'operations' && h(Operations, { ...props, user }),
      user && selection.tab !== 'operations' && (selection.id ? h(Fragment, null,
        h(ResourceState, { resource, refresh }), order && h(Fragment, null,
          h('header', { className: 'k8s-order-head' }, h('div', null,
            h('p', { className: 'k8s-muted' }, shortId(order.id)),
            h('h2', null, order.root_cause_events?.[0]?.payload?.root_cause?.summary || order.context?.workload?.name || `工单 ${shortId(order.id)}`)),
          h('span', { className: 'k8s-status', 'data-status': order.status }, statusLabel(order.status))),
          h('nav', { className: 'k8s-tabs', 'aria-label': '工单详情' }, Object.entries(tabs).map(([id, label]) =>
            h('button', { key: id, type: 'button', 'aria-current': id === selection.tab ? 'page' : undefined,
              onClick: () => actions.tab(id) }, label))),
          h(Detail, { ...props, key: `${order.id}/${selection.tab}`, user, order }))) :
        h('div', { className: 'k8s-empty' }, h('h2', null, '选择工单'), h('p', { className: 'k8s-muted' }, '从左侧工单栏打开一张工单。')))))
  }

  return { Main, Sidebar }
}
