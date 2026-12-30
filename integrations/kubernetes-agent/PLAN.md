# KubernetesAgent 接入 DSH 的实现计划

## 目标

用 DSH Agent 处理工单诊断、修复建议和用户追问。让运维人员在 DSH Web 中查看工单、审阅计划、完成审批，并跟踪执行与恢复。以 KubernetesAgent 的独立部署版本作为行为基线。

## 1. 接入现有工作台

在 Cordis 插件的 Host 端注册受 DSH Web 认证保护的控制面代理。在 Web 端通过 `dsh.client` 注册原生主区页面与匹配的左栏导航。进入模式时工单列表占用会话列表位置，退出后恢复 DSH 会话栏。DSH Host 随启动提供界面，沿用 FastAPI 工单接口与登录。

在独立的 DSH 数据目录加载插件。本机验证登录、工单切换、筛选、审批与只读角色，以及从控制台访问校验、执行、恢复和分批视图。检查亮色及暗色、窄幅抽屉和控制面不可用状态。

## 2. 将分析服务切换到 DSH

1. 以 `app/agent_gateway/contracts.py` 和 `client.py` 为兼容面。覆盖提交、查询、取消、创建工单会话及分页会话读取。保留 Python dispatcher、outbox、工单代次和结果导入。
2. 在 DSH Host 注册托管分析服务。持久化工单 UUID 到 DSH 会话的映射，以及 run ID、输入哈希、运行状态和结果。受理成功以会话与运行记录已持久化为准。先处理重复受理、取消与完成竞争、重启后的未决任务，以及旧代次结果拒收。
3. 为工单会话配置专用 Agent preset 和 tool scope。模型读取已脱敏且绑定该工单的证据，通过 Cordis 工具提交诊断和结构化候选。调用方绑定、证据引用、计划字段和授权范围均由代码校验。控制面继续验证候选并生成计划版本。Kubernetes 写操作继续经人工审批和现有独立执行服务。
4. 在工作台和 DSH 会话间建立工单导航。保留提问、补充证据、重新分析和历史会话访问。工单、分析结果和会话失配时，界面报告状态并拒绝提交过期候选。
5. 在验证 DSH Agent 的全部入口后，将 KubernetesAgent 的 Agent Gateway 地址切到该插件。独立 Agent API 和 Runner 退出新部署的启动流程。

## 3. 按原系统行为验收

| 范围 | 验收路径 |
| --- | --- |
| 工单 | DAGGER 事件接入、去重、只读采集、重新采集、重试及状态筛选 |
| 分析 | 首次诊断、用户追问、重分析、补充证据、命令草稿和候选计划版本 |
| 校验与审批 | 策略拒绝、沙箱、集群 dry-run、批准、拒绝、过期、权限与版本绑定 |
| 执行 | 队列提交、执行器幂等、审计、执行失败处理与人工控制 |
| 恢复 | 健康观察、对账、有界补偿和人工升级 |
| 原有扩展 | 分批推进与暂停、资源建议与受控调整、按已验证 Revision 回退 |
| 可靠性 | 重复提交、并发取消、超时、DSH 重启、旧结果与未授权工单访问 |

在隔离数据库和测试执行器跑通完整工单。使用隔离集群记录已有 PR12 行为的部署验收。报告各路径的实测结果，分别列明模拟与真实集群证据。

## 参考

- [DSH 插件开发教程](https://dumplinghuman.github.io/dsh-plugin-tutorial/)
- [Cordis 插件基础](https://dumplinghuman.github.io/dsh-plugin-tutorial/02-cordis-basics)
- [工具注册](https://dumplinghuman.github.io/dsh-plugin-tutorial/03-first-tool)
- [会话与持久化](https://dumplinghuman.github.io/dsh-plugin-tutorial/07-session)
- [打包与发布](https://dumplinghuman.github.io/dsh-plugin-tutorial/09-publish)
- [DSH Web 客户端模块](../../docs/subsystems/client-modules.md)
- [DSH 右侧栏注册 API](../../docs/subsystems/sidebar-right.md)
