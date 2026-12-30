# KubernetesAgent 控制台

[English](README.md) | 中文

「Kubernetes 自愈」是 DSH Web 的原生模式。进入后，左侧会话栏换成可筛选的工单栏，主区展示诊断、校验、审批、执行与恢复、分批、资源建议和审计。返回普通会话时，左侧恢复原来的会话栏。

## 226 集群一键启动

在已配置的 Windows 工作区中，从 `H:\deepseek-harness-k8sAgent` 运行一键启动脚本。首次使用此分支时，需要先安装并构建 DSH，再准备部署目录 `dist/cluster-226`。Git 管理插件和启动脚本，本地运行环境、会话数据和凭据由 Git 忽略。

- `control-plane` 是 [KubernetesAgent](https://github.com/WyYong7240/KubernetesAgent) 的 `dev` 源码目录，内含已安装项目依赖的 `.venv` 和本地 `.env`。
- `node` 保存 Node.js 和 Corepack，`corepack` 保存仓库指定版本的 pnpm 缓存。
- `dsh-home` 保存专用 DSH 数据。沙箱和 dry-run 的客户端证书位于 `control-plane/.tmp/cluster-226/pki`。
- Windows OpenSSH 使用本机的 SSH 密钥与主机信任配置连接 `192.168.3.226`。

```powershell
Set-Location H:\deepseek-harness-k8sAgent
& .\integrations\kubernetes-agent\start-226.ps1
```

从启动器打开的 DSH Web 进入「Kubernetes 自愈」，使用本地 `.env` 中 `AUTH_USER_ID` 对应的 KubernetesAgent 账号登录。DSH 登录与 KubernetesAgent 登录各自独立。

入口启动控制面、采集、分析调度、校验和 SSH 转发，连接 226 的 PostgreSQL、MCP、Prometheus、沙箱和 Kubernetes dry-run。226 的实际修复执行维持锁定。按 Ctrl+C 停止本次启动的服务。

如果启动时读取 226 的远端配置超时，启动器会重试一次。持续失败时，先验证本机能通过现有 SSH 配置连接 226，再重新启动。

```powershell
& "$env:WINDIR\System32\OpenSSH\ssh.exe" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5 192.168.3.226 hostname
```

## 单独启动 DSH Web

从 DSH 仓库根目录启动 Web。控制台由 DSH Host 同时加载。首次更新本仓库后构建一次侧栏模块。

```powershell
Set-Location H:\deepseek-harness-k8sAgent
corepack pnpm --filter @deepseek-ai/dsh-client-ui-sidebar bundle
$env:DSH_HOME = Join-Path (Get-Location) 'dist\cluster-226\dsh-home'
corepack pnpm dsh --profile web --patch integrations/kubernetes-agent/kubernetes.patch.yml --host 127.0.0.1 --port 3080
```

从启动终端给出的地址打开 DSH，点击左侧「Kubernetes 自愈」。需要让平时的 `corepack pnpm start:web` 也加载模式时，将 `kubernetes.patch.yml` 的两条记录合并至对应 DSH 数据目录的 `profiles/web/cordis.patch.yml`，把两处 `name` 都改成绝对 `file:///H:/deepseek-harness-k8sAgent/integrations/kubernetes-agent/…` URL。保留该配置文件已有记录。

如果只需先查看控制台，可以用 `console.patch.yml` 替代 `kubernetes.patch.yml`。工单分析需要加载完整 overlay。

控制台调用已有的 KubernetesAgent FastAPI 控制面，默认是 `http://127.0.0.1:38889`。原控制面继续负责登录、角色判断和 CSRF。把 DSH Web 的实际访问地址 `http://127.0.0.1:3080` 加入控制面的 `AUTH_ALLOWED_ORIGINS`。控制面、PostgreSQL、采集与执行进程仍按现有部署启动。使用专用 `DSH_HOME` 隔离工单原生会话，能登录该 DSH 实例的用户也能浏览该实例的原生会话。

## 接入工单分析

在 `kubernetes.patch.yml` 中确认 `cwd` 和 DSH 的模型路由。给 DSH 与 KubernetesAgent 控制面及分析调度器配置同一个 `AGENT_SERVICE_INTERNAL_TOKEN`。在控制面和调度器的环境中将 `AGENT_SERVICE_URL` 指向 `http://127.0.0.1:38901`。分析网关和控制台由上面的同一条 DSH 命令加载。

分析插件在回环地址监听原 Agent Gateway 接口。工单会话、运行状态和历史投影保存在该 `DSH_HOME` 下。已受理的排队任务在 Host 重启后继续处理，中断的分析标记为失败，后续由控制面发起新一轮。分析轮次达到 `runTimeoutMs` 后取消当前模型请求，并向控制面返回超时失败。旧工单的修复与审批记录仍由控制面管理。

在「诊断与方案」页，可以直接给 DSH 追问、补充证据或生成新版可审批草案。点击「在 DSH 对话中打开」会切换到该工单的原生聊天界面，工作台先向原控制面查询当前用户有权访问的会话，DSH Host 再验证工单和持久化会话的绑定。只有工单分析轮次会开放结构化候选提交工具。测试模型配置应设为 `simulated: true`，让控制面继续拒绝模拟结果中的变更计划。

## 迁移已有工单

已有工单的会话 ID 和分析运行 ID 在切换时保持一致，工单页可以继续读取旧消息与历史运行。旧记录在控制台工单会话中展示。DSH 的原生对话从迁移后的第一次 DSH 分析开始，续问仍绑定同一工单会话。个人聊天属于独立 Agent 的聊天历史。

切换前停止旧控制面调度器继续投递，等旧 Agent 队列中的运行结束后停止旧 Agent。用旧 Agent 所用 PostgreSQL 的只读连接导出，在 DSH Host 启动前导入，最后切换控制面与调度器的 `AGENT_SERVICE_URL`。中断的导出文件、未结束的旧运行和相互冲突的会话绑定会导致迁移退出。

在 DSH 仓库根执行以下命令，目标文件应保存在有访问控制的目录。脚本从环境变量 `KUBERNETES_AGENT_LEGACY_DATABASE_URL` 读取旧 Agent 数据库 URL，使用 `postgresql+asyncpg://`。

```powershell
$env:DSH_HOME = Join-Path (Get-Location) 'dist\cluster-226\dsh-home'
python integrations/kubernetes-agent/export-legacy-history.py H:\private\k8s-agent-history.jsonl
node integrations/kubernetes-agent/import-legacy-history.js H:\private\k8s-agent-history.jsonl
```

导入使用同一个 DSH 数据目录。已导入的同一份文件可重复验证，工单与审核记录继续保存在原控制面数据库。切换后启动 DSH、控制面、调度器和原执行器。新配置的诊断和交互均由 DSH 提供，旧 Agent API 和 Runner 可以停止。

在 DSH 仓库根运行 `node --test integrations/kubernetes-agent/*.test.js`，检查配置路由、分析 HTTP 契约、幂等受理、取消和重启后的运行状态。

[本机联调验收](acceptance/README.zh.md)提供带 PostgreSQL 的完整工单用例和已验证范围。
