"""Review real-model query and change proposals on synthetic evidence."""

import asyncio
from datetime import UTC, datetime
import os
from urllib.parse import urlsplit
from uuid import uuid4

import pytest

from app.agent_gateway.client import HttpAgentGateway
from app.agent_gateway.contracts import AnalysisRequest, AnalysisState
from app.policy.schemas import CommandPlanDraft
from app.policy.service import target_facts
from app.policy.validator import ScopePolicy, validate_plan


@pytest.mark.skipif(
    os.getenv("K8S_DSH_REAL_MODEL_TEST") != "1",
    reason="Explicit opt-in uses the configured DeepSeek API",
)
@pytest.mark.parametrize(
    "intent, instruction",
    [
        (
            "query",
            "仅建议一个 kubectl get deployment 只读查询候选，引用 ev-synthetic-deployment。"
            "将计划放在 plan_candidates 中，不提出任何变更。",
        ),
        (
            "change",
            "仅提交一个从 3 增至 4 副本的扩容候选，引用 ev-synthetic-deployment。"
            "给出恢复到 3 副本的补偿和 300 秒的可用副本验证。将计划放在 plan_candidates 中。",
        ),
    ],
)
async def test_real_model_proposes_policy_valid_plan(intent, instruction):
    gateway = os.environ.get("K8S_DSH_REAL_GATEWAY_URL", "http://127.0.0.1:38907")
    assert urlsplit(gateway).hostname == "127.0.0.1"
    ns, name = "k8sagentsystem", "fixture-checkout"
    now = datetime.now(UTC)
    scope = {
        "cluster": "local-dsh-model-acceptance",
        "namespace": ns,
        "workload": {"kind": "Deployment", "name": name, "uid": "fixture-deployment"},
    }
    snapshot = {
        "schema_version": "1.0",
        "source_event": {
            "root_cause": {
                "summary": "Synthetic checkout Deployment has two available Pods out of three"
            }
        },
        "scope": scope,
        "target": {
            "kind": "Deployment",
            "name": name,
            "namespace": ns,
            "uid": "fixture-deployment",
            "resource_version": "100",
            "spec": {"replicas": 3, "strategy": {"type": "RollingUpdate"}},
            "status": {"available_replicas": 2},
        },
        "policy_facts": {
            "enrolled": True,
            "collected_at": now.isoformat(),
            "hpa_enabled": False,
            "pdb_disruptions_allowed": 1,
        },
        "evidence": [
            {
                "id": "ev-synthetic-deployment",
                "status": "ok",
                "source": "synthetic",
                "operation": "target",
                "summary": "Fixture Deployment desired replicas 3, available replicas 2, no other facts recorded.",
            }
        ],
    }
    request = AnalysisRequest(
        work_order_id=uuid4(),
        run_id=uuid4(),
        attempt_count=0,
        analysis_generation=1,
        context_version=1,
        authorized_scope=scope,
        context_snapshot=snapshot,
        supplementary_inputs=[{"role": "user", "content": instruction}],
    )
    client = HttpAgentGateway(gateway, token=os.environ["AGENT_SERVICE_INTERNAL_TOKEN"])
    try:
        await client.submit(request)
        async with asyncio.timeout(125):
            while True:
                result = await client.get(request.run_id)
                if result.state not in (AnalysisState.QUEUED, AnalysisState.RUNNING):
                    break
                await asyncio.sleep(1)
        assert result.state == AnalysisState.SUCCEEDED, result.error_code
        assert result.result.diagnosis["engine"] == "dsh"
        plans = [
            CommandPlanDraft.model_validate(plan)
            for plan in result.result.plan_candidates
        ]
        assert len(plans) == 1
        assert plans[0].intent == intent
        review = validate_plan(
            plans[0],
            scope=ScopePolicy(frozenset({ns})),
            facts=target_facts(snapshot),
            now=now,
        )
        assert review.accepted, review.reasons
    finally:
        await client.close()
