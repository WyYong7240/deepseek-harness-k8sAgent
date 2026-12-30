# KubernetesAgent 本机联调验收

[English](README.md) | 中文

用例运行真实 DSH Agent、Python 调度器和 PostgreSQL。测试模型产生固定工单的候选，控制面校验候选并记录审批。默认用例通过测试替身提供 Kubernetes 写入和健康读数，kind 用例访问隔离 Kubernetes API。

## 运行工单验收

准备仅供测试的 PostgreSQL、已构建的 DSH 和能运行原 KubernetesAgent 测试的 Python 环境。测试在数据库中创建独立 schema。以下两个 PowerShell 使用同一个临时服务令牌。

在 DSH 仓库根目录启动测试 Host。

```powershell
$env:DSH_HOME = Join-Path $env:TEMP ('dsh-kubernetes-acceptance-' + [guid]::NewGuid().ToString('N'))
$env:AGENT_SERVICE_INTERNAL_TOKEN = 'fixture-gateway-local-acceptance'
corepack pnpm dsh --profile web --patch integrations/kubernetes-agent/acceptance/fixture.patch.yml --port 3084 --no-open
```

在另一个终端设置隔离数据库的 SQLAlchemy URL，再运行：

```powershell
$env:AGENT_SERVICE_INTERNAL_TOKEN = 'fixture-gateway-local-acceptance'
$backend = 'H:\deepseek-harness-k8sAgent\dist\cluster-226\control-plane'
$env:PYTHONPATH = "$backend;$backend\tests"
Set-Location H:\deepseek-harness-k8sAgent\integrations\kubernetes-agent\acceptance
& "$backend\.venv\python.exe" -m pytest -o asyncio_mode=auto -o 'markers=postgres: PostgreSQL tests' -q test_dsh_approved_workflow.py test_dsh_timeout.py
```

这条用例验证故障上下文采集、原 outbox 调度、DSH 分析、候选通过原策略、沙箱和 dry-run 测试适配器、审批 API、执行请求、一次应用和最终 `RESOLVED`。测试 overlay 明确允许合成候选经过审批，以覆盖执行入口。普通测试模型部署应保持 `simulated: true`。

超时用例让测试模型等待取消。它检查控制面收到 `FAILED` 和 `dsh_analysis_timeout`，同一工单的下一轮正常完成，重试最初的运行 ID 仍返回原失败。

重启同一个测试 Host，保留 `DSH_HOME`。在 DSH Web 重新打开刚通过验收的「工单」会话，可以读取重启前的分析。发送「核对工单会话重启后的证据和工具范围」，测试模型只在专用系统指令存在且当前没有可调用工具时回复「已恢复工单会话、诊断角色和工具范围。」

## 验证实际模型

用配置了 DeepSeek 凭据的独立 DSH Host 加载分析插件，把分析端口设为 38907，保留 `simulated: true`。将相同的网关令牌提供给测试进程，设置 `K8S_DSH_REAL_MODEL_TEST=1`，再运行 `python -m pytest -o asyncio_mode=auto -q test_dsh_real_model.py`。测试仅发送合成的 Deployment 证据，通过原控制面的 schema 和策略检查候选。

## 验证隔离 Kubernetes 写入

在 WSL Ubuntu 的 Docker 中创建名为 `dsh-k8s-acceptance` 的 kind 1.30 测试集群。使用单独的 kubeconfig，在其中创建带有 `ops-agent.io/enrolled=true` 标签的 `k8sagentsystem` 命名空间，并加载 KubernetesAgent 的 `deploy/pr8-test-workload.yaml` 与 `deploy/pr12-executor` 下的五个 YAML 清单。开始验收时 `pr8-test-web` 应有 2 个可用副本，并保留 executor bootstrap 锁。

按本页第一节启动 DSH 测试 Host 和隔离数据库，然后在同样配置了 `TEST_DATABASE_URL` 和临时服务令牌的 PowerShell 中运行：

```powershell
& H:\deepseek-harness-k8sAgent\integrations\kubernetes-agent\acceptance\run-kind-acceptance.ps1
```

脚本核对 kind 节点标签和测试对象，短期签发 `pr10-executor` 服务账户令牌，完成验收后恢复 bootstrap 锁。测试经过原审批接口和受控执行器，使用真实 Kubernetes API 做服务端 dry-run、一次扩容写入和就绪观测。沙箱报告与 Prometheus 业务指标由测试替身提供，审批账户与 PostgreSQL 均为隔离测试环境。执行器通过进程内入口调用，这个用例覆盖集群鉴权和准入，独立 executor 的 mTLS 部署需要另行验收。

## 验证原生控制台

使用隔离的 `DSH_HOME`，在仓库根目录同时传入 `--patch integrations/kubernetes-agent/console.patch.yml` 与 `--patch integrations/kubernetes-agent/acceptance/fixture.patch.yml`，以 `--host 127.0.0.1 --port 3094 --no-open` 启动 Web profile。将终端输出重定向到测试目录内的日志，并将其路径赋给 `K8S_DSH_BROWSER_LOG`。设置与第一节相同的 `PYTHONPATH`，在 `acceptance` 下运行 `python -m pytest -o asyncio_mode=auto -q test_native_console.py`。该测试使用本机 Chrome 和短期启动的 FastAPI 测试控制面，使用默认控制面端口 38889。

## 当前证据

- DSH 原生控制台通过实际浏览器与 FastAPI 联调。亮色桌面操作员进入模式，从左栏选中工单，提交并批准方案。390 像素暗色窗口下，工单抽屉可打开和收起，查看者可浏览历史，审批操作按权限隐藏。两次测试都验证了返回普通会话后卸载工单模式。
- 原 KubernetesAgent 的 PostgreSQL 测试通过 67 项，另有工单会话、分批、资源建议、恢复验证及采集测试通过 68 项。完整工单用例使用单独的 PostgreSQL 和测试 API，覆盖 DSH 候选经过审批至恢复的路径。
- 旧 Agent 数据从 PostgreSQL 导入 DSH 后，原工作台接口按原会话 ID 读到消息及运行。DSH 续问保留会话 ID，并接续历史消息序号。
- 重启 DSH Host 后，浏览器读到原工单会话与既有回复。对话中的跟进轮次恢复了工单诊断角色，可调用工具为空。
- DeepSeek 官方模型在合成证据上生成只读查询和扩容候选。两类候选均通过原控制面的 schema 与策略校验。
- 独立 kind Kubernetes 1.30.13 集群验证了两项执行准入策略的类型检查和 bootstrap 锁拒绝。服务端 dry-run 接受合法的 2→3 扩容、限额内的 CPU 和内存调整以及固定摘要的镜像，拒绝修改 `paused`、超界 CPU 和可变镜像标签。[kind v0.29.0 发布记录](https://github.com/kubernetes-sigs/kind/releases/tag/v0.29.0)
- 真实集群工单通过 DSH 候选、沙箱测试报告、真实服务端 dry-run、原审批 API 和受控执行器。Kubernetes 收到一次合法的 2→3 扩容，报告 3 个就绪和可用副本，工单进入 `RESOLVED`。业务指标来自测试替身，启动锁已恢复。
