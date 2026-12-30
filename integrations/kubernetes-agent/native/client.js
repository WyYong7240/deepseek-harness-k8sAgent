/** Mount the KubernetesAgent main panel and its matching navigation. */
window.__ModuleLoader__.load({
  id: '@kubernetes-agent/dsh-console',
  factory(require) {
    const React = require('react')
    const { defineStore } = require('@deepseek-ai/dsh-client-store')
    const panel = 'kubernetes-agent'
    const ns = 'kubernetesAgentConsole'
    const assets = file => new URL(`api/kubernetes-agent/${file}`, document.baseURI).href

    function PanelIcon({ size }) {
      return React.createElement('span', { className: 'k8s-mode-marker', 'aria-hidden': true,
        style: { width: size, height: size } }, '◇')
    }

    return {
      inject: ['slots', 'locale', 'layout', 'uiWorkspace', 'resources'],
      async apply(ctx) {
        const [data, ui] = await Promise.all([import(assets('native-data.js')), import(assets('native-ui.js'))])
        const client = data.createControlClient()
        const { Main, Sidebar } = ui.createConsole(React)
        const store = defineStore({
          init: () => ({ id: null, tab: 'overview', status: '', source: '', page: 1 }),
          actions: {
            select(draft, id) { draft.id = id; draft.tab = 'overview' },
            tab(draft, tab) { draft.tab = tab },
            filter(draft, key, value) { draft[key] = value; draft.page = 1 },
            page(draft, page) { draft.page = page },
          },
        })
        const t = ctx.locale.bind(ns)
        ctx.effect(() => ctx.locale.register(ns, { zh: { title: 'Kubernetes 自愈' }, en: { title: 'Kubernetes self-healing' } }),
          'kubernetes-agent.locale')
        ctx.effect(() => {
          const stylesheet = document.createElement('link')
          stylesheet.rel = 'stylesheet'
          stylesheet.href = assets('native.css')
          document.head.append(stylesheet)
          return () => stylesheet.remove()
        }, 'kubernetes-agent.stylesheet')
        ctx.effect(() => ctx.resources.register(client.provider), 'kubernetes-agent.resources')
        const pageActions = () => ({ request: client.request, refresh: client.refresh,
          leave: () => ctx.layout.selectPanel(null),
          async openSession(id, sessionId) {
            const url = new URL(assets('session'))
            url.search = new URLSearchParams({ orderId: id, sessionId })
            const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
            if (!response.ok || (await response.json()).sessionId !== sessionId) {
              throw new Error('暂时无法打开 DSH 会话，请确认工单已完成首次分析')
            }
            await ctx.uiWorkspace.openSession(sessionId)
          },
        })
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: panel, locale: ns, store, inject: pageActions,
        }, Main)), 'kubernetes-agent.main')
        ctx.effect(() => ctx.slots.inject('sidebar.panel.navigation', () => ctx.slots.register({
          name: 'sidebar.panel.navigation', key: panel, locale: ns, store, inject: pageActions,
        }, Sidebar)), 'kubernetes-agent.sidebar')
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: panel, order: 30, label: () => t('title'), locale: ns,
        }, PanelIcon)), 'kubernetes-agent.navigation')
      },
    }
  },
})
