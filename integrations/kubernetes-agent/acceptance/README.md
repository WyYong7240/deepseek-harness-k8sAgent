# KubernetesAgent local acceptance

English | [中文](README.zh.md)

The tests run the DSH Agent, the Python dispatcher, and PostgreSQL. A fixture model proposes a fixed change, and the control plane validates it and records approval. The default tests use substitutes for Kubernetes writes and health data. The kind test calls an isolated Kubernetes API.

## Run the work-order acceptance tests

Prepare a test PostgreSQL database, a built DSH checkout, and a Python environment that can run the KubernetesAgent tests. Each test creates an independent database schema. Use the same temporary service token in both PowerShell terminals.

Start the test Host from the DSH repository root.

```powershell
$env:DSH_HOME = Join-Path $env:TEMP ('dsh-kubernetes-acceptance-' + [guid]::NewGuid().ToString('N'))
$env:AGENT_SERVICE_INTERNAL_TOKEN = 'fixture-gateway-local-acceptance'
corepack pnpm dsh --profile web --patch integrations/kubernetes-agent/acceptance/fixture.patch.yml --port 3084 --no-open
```

In the second terminal, configure the isolated SQLAlchemy database URL, then run the tests.

```powershell
$env:AGENT_SERVICE_INTERNAL_TOKEN = 'fixture-gateway-local-acceptance'
$backend = 'H:\deepseek-harness-k8sAgent\dist\cluster-226\control-plane'
$env:PYTHONPATH = "$backend;$backend\tests"
Set-Location H:\deepseek-harness-k8sAgent\integrations\kubernetes-agent\acceptance
& "$backend\.venv\python.exe" -m pytest -o asyncio_mode=auto -o 'markers=postgres: PostgreSQL tests' -q test_dsh_approved_workflow.py test_dsh_timeout.py
```

The workflow covers context collection, the outbox dispatcher, DSH analysis, policy checks, sandbox and dry-run adapters, approval, an execution request, one application of the change, and the final `RESOLVED` state. The fixture overlay permits synthetic proposals to proceed through approval. Keep `simulated: true` for ordinary test model deployments.

The timeout test has the fixture model wait for cancellation. It checks that the control plane receives `FAILED` and `dsh_analysis_timeout`, the next run of the work order completes, and retrying the original run ID returns the original failure.

Restart the test Host with the same `DSH_HOME`. Reopen the work-order session in DSH Web and check the previous analysis. Ask the model to check the session's evidence and available tools after restart. The fixture replies that the work-order session, diagnosis role, and tool scope were restored only when the dedicated instructions are present and the turn has no callable tools.

## Verify the real model

Load the analysis plugin into a dedicated DSH Host configured with DeepSeek credentials. Set the analysis port to 38907 and keep `simulated: true`. Provide the same gateway token to the test process, set `K8S_DSH_REAL_MODEL_TEST=1`, and run `python -m pytest -o asyncio_mode=auto -q test_dsh_real_model.py`. The test sends synthetic Deployment evidence and validates the proposals with the original control plane's schema and policy.

## Verify writes on an isolated Kubernetes cluster

Create a kind 1.30 test cluster named `dsh-k8s-acceptance` under Docker in WSL Ubuntu. With a separate kubeconfig, create a namespace named `k8sagentsystem` with the label `ops-agent.io/enrolled=true`, then apply `deploy/pr8-test-workload.yaml` and the five manifests under `deploy/pr12-executor` in KubernetesAgent. Start with two available replicas of `pr8-test-web` and keep the executor bootstrap lock in place.

Start the DSH test Host and isolated database as described above. In a PowerShell terminal with `TEST_DATABASE_URL` and the same temporary service token, run the kind acceptance script.

```powershell
& H:\deepseek-harness-k8sAgent\integrations\kubernetes-agent\acceptance\run-kind-acceptance.ps1
```

The script checks the kind node labels and test objects, creates a short-lived `pr10-executor` service account token, and restores the bootstrap lock at teardown. The test uses the approval API and the scoped executor to run a server-side dry-run, apply one scale operation, and observe readiness. Fixtures provide the sandbox report and Prometheus application metrics. The approval user and PostgreSQL instance are isolated. This test calls the executor in process, so standalone executor mTLS has a separate acceptance path.

## Verify the native console

With an isolated `DSH_HOME`, start the Web profile from the repository root with `--patch integrations/kubernetes-agent/console.patch.yml`, `--patch integrations/kubernetes-agent/acceptance/fixture.patch.yml`, and `--host 127.0.0.1 --port 3094 --no-open`. Redirect startup output to a test log and set `K8S_DSH_BROWSER_LOG` to that path. Use the same `PYTHONPATH` as above and run `python -m pytest -o asyncio_mode=auto -q test_native_console.py` from `acceptance`. The test uses local Chrome and a temporary FastAPI control plane on port 38889.

## Verified behavior

- DSH and FastAPI were exercised through a browser. In a light desktop viewport, an operator selected a work order in the sidebar, submitted a plan, and approved it. In a dark 390-pixel viewport, the work-order drawer opened and closed, and a viewer could see history with approval controls hidden. Both cases returned to ordinary chats.
- The standalone KubernetesAgent suite passed 67 PostgreSQL tests and 68 tests for work-order sessions, staged rollouts, resource recommendations, recovery verification, and collection. The integration workflow uses separate PostgreSQL and test APIs to cover the DSH proposal through approval and recovery.
- After importing the old Agent data from PostgreSQL, the console API read messages and runs by their original session IDs. DSH follow-ups kept the work-order session ID and continued the message sequence.
- The browser read existing work-order sessions after a DSH Host restart. Follow-up turns restored the work-order diagnosis role with no callable tools.
- The official DeepSeek model proposed read-only queries and a scale change from synthetic evidence. The original schema and policy accepted both types of proposal.
- An isolated kind Kubernetes 1.30.13 cluster verified both admission policies and bootstrap denial. Server-side dry-run accepted 2-to-3 scaling, CPU and memory within limits, and image digests. It rejected changes to `paused`, values outside the limits, and mutable image tags. [kind v0.29.0 release](https://github.com/kubernetes-sigs/kind/releases/tag/v0.29.0)
- A cluster test passed using a DSH proposal, a sandbox fixture report, a real server-side dry-run, the approval API, and the scoped executor. Kubernetes accepted one 2-to-3 scale operation, reported three ready and available replicas, and the work order reached `RESOLVED`. Application metrics came from a fixture, and the bootstrap lock was restored.
