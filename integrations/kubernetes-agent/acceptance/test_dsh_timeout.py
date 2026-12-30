"""A timed-out DSH turn releases its work order for another analysis."""

import asyncio
import os
from urllib.parse import urlsplit
from uuid import uuid4

from app.agent_gateway.client import HttpAgentGateway
from app.agent_gateway.contracts import AnalysisRequest, AnalysisState


async def settled(gateway, run_id):
    async with asyncio.timeout(20):
        while True:
            snapshot = await gateway.get(run_id)
            if snapshot.state not in (AnalysisState.QUEUED, AnalysisState.RUNNING):
                return snapshot
            await asyncio.sleep(0.1)


async def test_timeout_releases_same_session_and_late_retry_keeps_failure():
    address = os.environ.get("K8S_DSH_ACCEPTANCE_GATEWAY_URL", "http://127.0.0.1:38904")
    assert urlsplit(address).hostname == "127.0.0.1"
    gateway = HttpAgentGateway(
        address, token=os.environ["AGENT_SERVICE_INTERNAL_TOKEN"]
    )
    order_id = uuid4()
    context = {
        "target": {
            "kind": "Deployment",
            "name": "compose-post-service",
            "uid": "fixture-uid",
            "resource_version": "1",
            "spec": {"replicas": 2},
        },
        "evidence": [{"id": "ev-fixture", "operation": "target", "status": "ok"}],
    }

    def request(delayed=False):
        return AnalysisRequest(
            work_order_id=order_id,
            run_id=uuid4(),
            attempt_count=0,
            analysis_generation=1,
            context_version=1,
            task_type="discussion",
            authorized_scope={
                "cluster": "cluster-test",
                "namespace": "k8sagentsystem",
                "workload": {"kind": "Deployment", "name": "compose-post-service"},
            },
            context_snapshot={**context, "fixture_delay_until_abort": delayed},
        )

    try:
        stalled, next_run = request(delayed=True), request()
        first = await gateway.submit(stalled)
        second = await gateway.submit(next_run)
        assert first.session_id == second.session_id
        timed_out = await settled(gateway, stalled.run_id)
        assert timed_out.state == AnalysisState.FAILED
        assert timed_out.error_code == "dsh_analysis_timeout"
        assert timed_out.result is None
        outcome = await settled(gateway, next_run.run_id)
        assert outcome.state == AnalysisState.SUCCEEDED
        assert outcome.result.plan_candidates == []
        assert (await gateway.submit(stalled)).state == AnalysisState.FAILED
        assert (await gateway.get(stalled.run_id)).error_code == "dsh_analysis_timeout"
    finally:
        await gateway.close()
