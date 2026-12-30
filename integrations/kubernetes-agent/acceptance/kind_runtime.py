"""Connect the acceptance test to its disposable kind workload."""

import asyncio
from datetime import UTC, datetime
import os
from pathlib import Path
import time

from server.pr8_validator.kube import KubeClient
import yaml
from test_approvals import ReviewedAdapter


NAMESPACE = "k8sagentsystem"
TARGET = "pr8-test-web"
DEPLOYMENT_PATH = f"/apis/apps/v1/namespaces/{NAMESPACE}/deployments/{TARGET}"


class KindRuntime(KubeClient):
    def __init__(self, port, credential_dir):
        super().__init__(
            endpoint=f"https://127.0.0.1:{port}",
            ca_file=credential_dir / "ca.crt",
            token_file=credential_dir / "token",
            execution=True,
        )
        self.writes = 0
        self.dry_runs = 0
        guard_dir = (
            Path(os.environ["K8S_DSH_CONTROL_PLANE_ROOT"]) / "deploy/pr12-executor"
        )
        self.guards = [
            document
            for name in ("20-scope.yaml", "25-deployment-fields.yaml")
            for document in yaml.safe_load_all(
                (guard_dir / name).read_text(encoding="utf-8")
            )
        ]

    @classmethod
    def selected(cls):
        if os.getenv("K8S_DSH_KIND_LIVE") != "1":
            return None
        port = int(os.environ["K8S_DSH_KIND_PORT"])
        if not 1024 < port <= 65535:
            raise ValueError("An explicit kind API port is required")
        return cls(port, Path(os.environ["K8S_DSH_KIND_CREDENTIAL_DIR"]))

    def request(self, method, path, **kwargs):
        if method == "PATCH":
            if path != DEPLOYMENT_PATH:
                raise AssertionError("Live acceptance cannot patch another workload")
            if kwargs.get("query", {}).get("dryRun") == "All":
                self.dry_runs += 1
            else:
                self.writes += 1
        return super().request(method, path, **kwargs)

    @property
    def target(self):
        return self.get(DEPLOYMENT_PATH, deadline=time.monotonic() + 5)

    async def wait_until_ready(self, replicas):
        async with asyncio.timeout(120):
            while True:
                target = self.target
                status = target.get("status", {})
                if (
                    target["spec"]["replicas"] == replicas
                    and status.get("observedGeneration")
                    == target["metadata"]["generation"]
                    and status.get("availableReplicas") == replicas
                ):
                    return
                await asyncio.sleep(1)

    async def observe(self, binding):
        started = datetime.now(UTC)
        meta = self.target["metadata"]
        return {
            "uid": meta["uid"],
            "resource_version": meta["resourceVersion"],
            "started_at": started.isoformat(),
        }


class LiveDryRun(ReviewedAdapter):
    """Use API admission before returning the worker's successful fixture report."""

    def __init__(self, api, source):
        self.api = api
        self.source = source

    async def validate(self, request):
        assert request.stage == "dry_run"
        source = self.source
        reviewed = request.binding["dry_run_request"]
        updated = self.api.request(
            "PATCH",
            reviewed["path"],
            deadline=time.monotonic() + 8,
            query=reviewed["query"],
            body=reviewed["body"],
        )
        assert updated["spec"]["replicas"] == source["replicas"] + 1
        assert (
            self.api.target["metadata"]["resourceVersion"] == source["resource_version"]
        )
        return await super().validate(request)
