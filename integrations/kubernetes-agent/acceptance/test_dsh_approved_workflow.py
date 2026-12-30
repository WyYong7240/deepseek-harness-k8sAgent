"""Run a DSH candidate through the original control plane with isolated PostgreSQL."""

from asyncio import sleep
from dataclasses import replace
from datetime import UTC, datetime, timedelta
import json
import os
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import select
from app.agent_gateway.dispatch import AnalysisDispatcher
from app.db.models import CommandPlan, ValidationRequest, WorkOrder
from app.models.api import RootCauseEventCreate
from app.security.models import LoginThrottle
from app.approvals import service as approvals
from app.validation import service as validation
from app.validation.worker import ValidationWorker
from app.execution.config import ExecutionSettings
from app.execution.executor import ControlledExecutor
from app.execution.models import ExecutionRun
from app.execution.worker import ExecutionWorker
from app.operations.policy import load_policy
from app.operations.registry import digest
from app.verification.collector import HealthCollector
from app.verification.models import VerificationRun
from app.verification.processor import VerificationProcessor
from app.verification.service import VerificationQueue
from app.verification.rules import Observation
from app.work_orders.service import WorkOrderService
from test_approvals import (
    ReviewedAdapter,
    Observer,
    application,
    request_approval,
    decision_body,
)
from test_pr7_security import security, authenticate
from test_verification_workflow import Cluster
import test_postgres_dispatcher as fixtures
from app.models.enums import AnalysisRequestStatus, WorkOrderStatus
from app.work_orders.session_view import load_work_order_session
from test_postgres_dispatcher import database, seed_context, outbox, order, DISPATCH
from kind_runtime import KindRuntime, LiveDryRun, TARGET


@pytest.mark.postgres
async def test_dsh_approved_workflow(database, monkeypatch, security, tmp_path):
    token = os.environ["AGENT_SERVICE_INTERNAL_TOKEN"]
    gateway = os.environ.get("K8S_DSH_ACCEPTANCE_GATEWAY_URL", "http://127.0.0.1:38904")
    assert urlsplit(gateway).hostname == "127.0.0.1"
    live = KindRuntime.selected()
    ns, target = "k8sagentsystem", TARGET if live else "compose-post-service"
    initial_target = live.target if live else None
    if live:
        assert initial_target["metadata"]["namespace"] == ns
        assert initial_target["metadata"]["name"] == target
        assert initial_target["spec"]["replicas"] == 2
        await live.wait_until_ready(2)
    base_event, base_responses = fixtures.context_event, fixtures.responses
    monkeypatch.setattr(
        fixtures,
        "CONTEXT_SETTINGS",
        replace(fixtures.CONTEXT_SETTINGS, allowed_namespaces=(ns,)),
    )
    monkeypatch.setattr(
        fixtures,
        "context_event",
        lambda: RootCauseEventCreate.model_validate_json(
            base_event()
            .model_dump_json()
            .replace("social-network", ns)
            .replace("compose-post-service", target)
        ),
    )
    monkeypatch.setattr(
        fixtures,
        "responses",
        lambda: {
            **{
                k: v.replace("social-network", ns).replace(
                    "compose-post-service", target
                )
                for k, v in base_responses().items()
            },
            **({"resources_get": json.dumps(initial_target)} if live else {}),
        },
    )
    config = replace(security, cluster="cluster-test", namespaces=(ns,))
    monkeypatch.setattr(
        approvals.SecuritySettings, "from_environment", classmethod(lambda cls: config)
    )
    for key, value in {
        "VALIDATION_CLUSTER_ID": "cluster-test",
        "VALIDATION_ALLOWED_NAMESPACES": ns,
        "EXECUTION_TEST_ENABLED": "true",
        "EXECUTION_CLUSTER_ID": "cluster-test",
        "EXECUTION_ALLOWED_NAMESPACES": ns,
        "EXECUTION_ALLOWED_TARGETS": target,
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("APPROVAL_POLICY_FILE", raising=False)
    monkeypatch.setenv("APP_ENV", "test")
    monkeypatch.setenv("CONTEXT_CLUSTER_ID", "cluster-test")
    monkeypatch.setenv("CONTEXT_ALLOWED_NAMESPACES", ns)
    monkeypatch.delenv("OPERATION_POLICY_FILE", raising=False)
    order_id = await seed_context(database)
    dispatcher = AnalysisDispatcher(
        database[0],
        owner="dsh-acceptance",
        settings=replace(
            DISPATCH,
            agent_service_url=gateway,
            internal_token=token,
            request_timeout_seconds=5,
        ),
    )
    try:
        assert await dispatcher.dispatch_once()
        for _ in range(80):
            await dispatcher.reconcile_once()
            state = await outbox(database)
            if state.status != AnalysisRequestStatus.SUBMITTED:
                break
            await sleep(0.25)
        assert state.status == AnalysisRequestStatus.CONFIRMED, (
            state.status,
            state.last_error_code,
        )
        assert state.result["diagnosis"]["engine"] == "dsh"
        evidence_snapshot = state.input_payload["context_snapshot"]
        assert state.result["diagnosis"]["observations"] == {
            name: evidence_snapshot[name]["count"] for name in ("pods", "events")
        }
        assert state.result["plan_candidates"][0]["intent"] == "change"
        async with database[0]() as session:
            plan = await session.scalar(
                select(CommandPlan).where(CommandPlan.work_order_id == order_id)
            )
            assert plan.accepted, plan.payload["reasons"]
            view = await load_work_order_session(session, order_id, dispatcher.gateway)
        assert (await order(database, order_id)).status == WorkOrderStatus.PLAN_READY
        assert view["agent_session_id"] == state.agent_session_id
        assert view["messages"][-1]["role"] == "assistant"
        factory = database[0]
        args = plan.payload["candidate"]
        source = args["preconditions"][0]
        async with factory.begin() as session:
            if not await session.get(LoginThrottle, "local"):
                session.add(LoginThrottle(id="local", failures=0))
            current = await session.get(WorkOrder, order_id)
            revision = current.control_revision
            check = await validation.submit(
                session,
                current,
                plan.id,
                request_key=uuid4(),
                version=plan.version,
                plan_hash=plan.plan_hash,
                revision=revision,
                actor=config.user_id,
                reason="verify integrated DSH plan",
            )
            validation_id = check.id
        checks = ValidationWorker(
            factory,
            sandbox=ReviewedAdapter(),
            dry_run=LiveDryRun(live, source) if live else ReviewedAdapter(),
        )
        assert await checks.run_once()
        async with factory.begin() as session:
            current = await session.get(WorkOrder, order_id)
            await validation.start(
                session,
                current,
                await session.get(ValidationRequest, validation_id),
                key=uuid4(),
                revision=current.control_revision,
                reason="verify fixture dry run",
            )
        assert await checks.run_once()
        ready = (config, order_id, validation_id, plan.plan_hash)
        app = application(
            factory,
            ready,
            observer=live
            or Observer(uid=source["uid"], version=source["resource_version"]),
        )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client:
            await authenticate(client)
            prefix, item, _ = await request_approval(client, ready)
            approval_url = prefix + f"/approvals/{item['id']}"
            decision = await client.post(
                approval_url + "/approve", json=decision_body(item, revision + 1)
            )
            assert decision.status_code == 200, decision.text
            queued = await client.post(
                approval_url + "/execute",
                json={
                    "request_id": str(uuid4()),
                    "control_revision": revision + 2,
                    "approval_binding_hash": item["binding_hash"],
                    "reason": "execute on the isolated acceptance workload",
                },
            )
            assert queued.status_code == 201, queued.text
            execution_id = UUID(queued.json()["id"])
        path = tmp_path / "health.json"
        path.write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "services": [
                        {
                            "cluster": "cluster-test",
                            "namespace": ns,
                            "target": target,
                            "prometheus_url": "https://metrics.invalid",
                            "metric_window_seconds": 30,
                            "queries": {
                                k: k
                                for k in (
                                    "error_rate",
                                    "requests",
                                    "alert_firing",
                                    "source_age_seconds",
                                )
                            },
                            "conditions": [
                                {
                                    "metric": "error_rate",
                                    "operator": "<=",
                                    "threshold": 0.01,
                                    "window_seconds": 30,
                                }
                            ],
                        }
                    ],
                }
            )
        )
        monkeypatch.setenv("VERIFICATION_POLICY_FILE", str(path))
        api = live or Cluster()
        if not live:
            api.namespace["metadata"]["name"] = ns
            api.target["metadata"].update(
                namespace=ns,
                name=target,
                uid=source["uid"],
                resourceVersion=source["resource_version"],
            )
            api.target["spec"]["replicas"] = source["replicas"]
            api.target["status"]["availableReplicas"] = source["replicas"]
        clock = [datetime.now(UTC)]

        async def sample(self, path, service):
            target = api.target
            replicas = target["spec"]["replicas"]
            status = target["status"]
            return Observation(
                collected_at=clock[0],
                source="explicit-test",
                target_uid=target["metadata"]["uid"],
                generation=target["metadata"]["generation"],
                observed_generation=(
                    status["observedGeneration"]
                    if live
                    else target["metadata"]["generation"]
                ),
                spec_hash=digest(target["spec"]),
                replicas=replicas,
                updated_replicas=status["updatedReplicas"] if live else replicas,
                total_replicas=status["replicas"] if live else replicas,
                ready_replicas=status["readyReplicas"] if live else replicas,
                available_replicas=status["availableReplicas"] if live else replicas,
                metrics={"error_rate": 0.001},
                requests=100,
                alert_firing=False,
                metrics_started_at=clock[0] - timedelta(seconds=30),
                metrics_ended_at=clock[0],
            )

        monkeypatch.setattr(HealthCollector, "collect", sample)
        executor = ControlledExecutor(
            factory,
            api,
            load_policy,
            ExecutionSettings.from_environment(),
            guards=live.guards if live else None,
        )
        assert await ExecutionWorker(factory, executor).run_once()
        async with factory() as session:
            run = await session.get(ExecutionRun, execution_id)
            assert run.status == "APPLIED", (run.status, run.error_code)
        assert api.writes == 1
        assert api.target["spec"]["replicas"] == source["replicas"] + 1
        if live:
            assert live.dry_runs == 1
            await live.wait_until_ready(source["replicas"] + 1)
        else:
            monkeypatch.setattr(
                "app.verification.processor.verify_guards", lambda *args, **kwargs: {}
            )
        processor = VerificationProcessor(
            factory,
            api,
            load_policy,
            ExecutionSettings.from_environment(),
            guards=live.guards if live else [],
        )
        verify = VerificationQueue(factory, processor)
        await verify.run_once()

        async def now(self):
            return clock[0]

        monkeypatch.setattr(WorkOrderService, "_database_now", now)
        for _ in range(15):
            clock[0] += timedelta(seconds=30)
            await verify.run_once()
        async with factory() as session:
            verified = await session.scalar(
                select(VerificationRun).where(
                    VerificationRun.execution_id == execution_id
                )
            )
            assert verified.result["business_health"] == "healthy", verified.result
        assert (await order(database, order_id)).status == WorkOrderStatus.RESOLVED
        assert api.writes == 1
    finally:
        await dispatcher.close()
