/** Keyless model fixture for the isolated KubernetesAgent approval and execution test. */
import { once } from 'node:events'

export const inject = ['llm']
export function apply(ctx) {
  ctx.effect(() => ctx.llm.registerAdapter(['k8s-smoke'], {
    providerInfo: provider => ({ id: provider, name: provider }),
    providerRetryPolicy: () => undefined,
    listModels: async provider => [{ provider, id: 'fixture', name: 'fixture' }],
    async prepareCall(provider, model) {
      return {
        model: { provider, id: model, name: model, contextWindow: 65536 },
        async *stream(options) {
          const latestUserMessage = options.messages.findLast(message => message.role === 'user')
          if (latestUserMessage?.content.some(block => block.type === 'text' && block.text === '核对工单会话重启后的证据和工具范围')) {
            const persona = [options.system, ...options.messages.filter(message => message.role === 'system')
              .flatMap(message => message.content.filter(block => block.type === 'text').map(block => block.text))]
            if (!persona.some(text => text?.includes('你是 KubernetesAgent 工单诊断助手')) || options.tools?.length) {
              throw new Error('Expected the persisted work-order persona and no callable tools for native follow-up')
            }
            const text = '已恢复工单会话、诊断角色和工具范围。'
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const prompt = options.messages.flatMap(message => message.content)
            .findLast(block => block.type === 'text' && block.text.includes('工单输入（JSON 数据）')).text
          const input = JSON.parse(prompt.split('工单输入（JSON 数据）\n').at(-1).split('\n')[0])
          const id = 'call-' + input.run_id
          if (options.messages.some(message => message.role === 'tool' && message.toolCallId === id)) {
            const text = 'Analyzed fixture and submitted the reviewed plan candidate.'
            yield {type:'block-start', index:0, blockType:'text'}
            yield {type:'text-delta', index:0, text}
            yield {type:'block-end', index:0, block:{type:'text',text}}
            yield {type:'finish', reason:{kind:'stop'}}
            return
          }
          if (input.authorized_scope.cluster !== 'cluster-test' ||
              input.authorized_scope.namespace !== 'k8sagentsystem' ||
              !['compose-post-service', 'pr8-test-web'].includes(input.authorized_scope.workload?.name)) {
            throw new Error('Fixture requires the isolated acceptance scope')
          }
          if (input.context_snapshot.fixture_delay_until_abort === true) {
            options.signal.throwIfAborted()
            await once(options.signal, 'abort')
            return
          }
          const target=input.context_snapshot.target
          const namespace=input.authorized_scope.namespace
          const replicas=target.spec.replicas
          const evidence=input.context_snapshot.evidence.find(x=>x.operation==='target'&&x.status==='ok') ??
            input.context_snapshot.evidence.find(x=>x.status==='ok')
          const command=replicas=>({tool:'kubectl',subcommand:'scale',namespace,resource_kind:target.kind,
            resource_name:target.name,arguments:{replicas}})
          const draft={
            schema_version:'1.0',intent:'change',display_command:'kubectl scale deployment/'+target.name+' --replicas='+String(replicas+1)+' -n '+namespace,
            command_spec:command(replicas+1),preconditions:[{kind:target.kind,name:target.name,uid:target.uid,resource_version:target.resource_version,replicas}],
            expected_change:'Increase fixture replicas by one',risk_level:'medium',
            rollback:{description:'Restore initial replica count',command_spec:command(replicas)},failure_action:'restore_replicas',
            verification:[{metric:'deployment_available_replicas',operator:'>=',threshold:replicas+1,window_seconds:300}],
            evidence_refs:[evidence.id],rationale:'Fixture exercise for durable policy and approval',
          }
          const name='submit_kubernetes_analysis'
          const args=JSON.stringify({diagnosis:{summary:'Fixture capacity is insufficient.'},command_drafts:[],
            plan_candidates:input.task_type==='discussion'?[]:[draft],evidence_refs:[evidence.id]})
          yield {type:'block-start',index:0,blockType:'tool-call'}
          yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args}
          yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}}
          yield {type:'finish',reason:{kind:'tool-calls'}}
        },
      }
    },
  }))
}
