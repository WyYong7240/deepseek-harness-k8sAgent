# KubernetesAgent console

English | [中文](README.zh.md)

Kubernetes Self-Healing is a native mode in DSH Web. The sidebar shows filterable work orders, and the main panel shows diagnosis, validation, approvals, execution and recovery, staged rollouts, resource recommendations, and audit records. Ordinary chats use the DSH session sidebar.

## Launch against cluster 226

Run the launcher from `H:\deepseek-harness-k8sAgent` in the configured Windows workspace. For a fresh checkout, install and build DSH and prepare the deployment directory `dist/cluster-226`. Git tracks the plugins and launcher and ignores the local runtimes, session data, and credentials.

- `control-plane` contains the [KubernetesAgent](https://github.com/WyYong7240/KubernetesAgent) `dev` checkout, a `.venv` with its dependencies, and the local `.env`.
- `node` contains Node.js and Corepack. `corepack` contains the repository's pinned pnpm cache.
- `dsh-home` holds dedicated DSH data. The sandbox and dry-run client certificates live in `control-plane/.tmp/cluster-226/pki`.
- Windows OpenSSH connects to `192.168.3.226` with its configured SSH key and host trust.

```powershell
Set-Location H:\deepseek-harness-k8sAgent
& .\integrations\kubernetes-agent\start-226.ps1
```

Open Kubernetes Self-Healing in the DSH Web window opened by the launcher. Sign in with the KubernetesAgent account configured as `AUTH_USER_ID` in the local `.env`. DSH and KubernetesAgent have separate sign-ins.

The launcher starts the control plane, context collection, analysis dispatch, validation, and SSH forwarding. It connects to cluster 226's PostgreSQL, MCP, Prometheus, sandbox, and Kubernetes dry-run services. Live remediation writes on 226 remain locked. Press Ctrl+C to stop the services from this launch.

The launcher retries once when a remote configuration read times out. If it still fails, verify that the configured SSH connection works, then restart.

```powershell
& "$env:WINDIR\System32\OpenSSH\ssh.exe" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5 192.168.3.226 hostname
```

## Run DSH Web separately

Start Web from the DSH repository root. DSH Host loads the console with the profile. Rebuild the sidebar module after updating the repository.

```powershell
Set-Location H:\deepseek-harness-k8sAgent
corepack pnpm --filter @deepseek-ai/dsh-client-ui-sidebar bundle
$env:DSH_HOME = Join-Path (Get-Location) 'dist\cluster-226\dsh-home'
corepack pnpm dsh --profile web --patch integrations/kubernetes-agent/kubernetes.patch.yml --host 127.0.0.1 --port 3080
```

Open the address in the terminal and select Kubernetes Self-Healing in the sidebar. To load the mode with `corepack pnpm start:web`, merge the two entries from `kubernetes.patch.yml` into `profiles/web/cordis.patch.yml` in the DSH data directory. Set both `name` fields to absolute `file:///H:/deepseek-harness-k8sAgent/integrations/kubernetes-agent/…` URLs and keep the existing entries.

Use `console.patch.yml` to load the console alone. Work-order analysis uses the full overlay.

The console uses the KubernetesAgent FastAPI control plane at `http://127.0.0.1:38889` by default. The control plane handles sign-in, roles, and CSRF. Add the actual DSH Web origin, such as `http://127.0.0.1:3080`, to its `AUTH_ALLOWED_ORIGINS`. Start the control plane, PostgreSQL, collection, and execution services with the existing deployment. A dedicated `DSH_HOME` isolates native work-order sessions. Anyone who can sign in to that DSH instance can browse its native sessions.

## Connect work-order analysis

Set the working directory and model route in `kubernetes.patch.yml`. Share `AGENT_SERVICE_INTERNAL_TOKEN` between DSH and the KubernetesAgent control plane and dispatcher. Set `AGENT_SERVICE_URL` to `http://127.0.0.1:38901` in the control plane and dispatcher. The full overlay loads both the analysis gateway and the console.

The analysis plugin serves the Agent Gateway API on loopback. It stores work-order sessions, run state, and history projections in `DSH_HOME`. Queued runs resume after a Host restart. Interrupted analysis runs become failures that the control plane can retry. At `runTimeoutMs`, the plugin cancels the pending model request and reports a timeout. The control plane retains existing remediation and approval records.

From Diagnosis and Plan, ask DSH follow-up questions, add evidence, or request a revised proposal for approval. Open in DSH Chat takes you to the work order's native conversation. The workbench asks the control plane which session the user can access, and DSH Host verifies the work-order binding. The structured proposal submission tool is available only during work-order analysis. Set `simulated: true` for test model deployments so the control plane rejects change plans from simulated results.

## Migrate existing work orders

Work-order session IDs and analysis run IDs carry over. The console can still display existing messages and historical runs. The first DSH analysis after migration starts the native conversation, and follow-up requests use the same work-order session. Personal chats belong to the standalone Agent's history.

Stop the old control-plane dispatcher, wait for its Agent queue to drain, and stop the old Agent. Export with a read-only connection to the old Agent database, import before starting DSH Host, then switch `AGENT_SERVICE_URL` in the control plane and dispatcher. An interrupted export, an unfinished run, or a conflicting session binding aborts migration.

Run these commands from the DSH repository root and write the export to an access-controlled directory. The export reads `KUBERNETES_AGENT_LEGACY_DATABASE_URL` in `postgresql+asyncpg://` format.

```powershell
$env:DSH_HOME = Join-Path (Get-Location) 'dist\cluster-226\dsh-home'
python integrations/kubernetes-agent/export-legacy-history.py H:\private\k8s-agent-history.jsonl
node integrations/kubernetes-agent/import-legacy-history.js H:\private\k8s-agent-history.jsonl
```

Import into the same DSH data directory. The importer can verify the same export again, and work orders and audit records stay in the original control-plane database. Start DSH, the control plane, the dispatcher, and the existing executor after switching. DSH handles diagnosis and interaction, and the old Agent API and Runner can stop.

Run `node --test integrations/kubernetes-agent/*.test.js` from the repository root to check routing, the analysis API, idempotent acceptance, cancellation, and run state after restart.

The [local acceptance guide](acceptance/README.md) covers the PostgreSQL-backed work-order tests and verified behavior.
