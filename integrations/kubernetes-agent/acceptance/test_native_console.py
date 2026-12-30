"""Exercise the actual DSH mode against the original authenticated FastAPI."""

import asyncio
from dataclasses import replace
import os
from pathlib import Path

import pytest
import uvicorn
from sqlalchemy import select

from app.db.models import FaultContext
from test_approvals import approval_ready, application, prepared, security, validation_db


@pytest.mark.skipif(not os.getenv("K8S_DSH_BROWSER_LOG"), reason="requires an isolated DSH host")
async def test_native_console_roles(validation_db, approval_ready, tmp_path):
    origin = os.getenv("K8S_DSH_BROWSER_BASE", "http://127.0.0.1:3094")
    port = int(os.getenv("K8S_DSH_BROWSER_CONTROL_PORT", "38889"))
    async with validation_db.begin() as session:
        context = await session.scalar(select(FaultContext).where(FaultContext.work_order_id == approval_ready[1]))
        context.evidence = [dict(source="fixture", operation="target", duration_ms=1, bytes=32, **item)
                            for item in context.evidence]
    for role in ("operator", "viewer"):
        config = replace(approval_ready[0], origins=(origin,),
                         roles=approval_ready[0].roles if role == "operator" else ("viewer",))
        app = application(validation_db, approval_ready, config=config)
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, lifespan="off", log_level="error"))
        task = asyncio.create_task(server.serve())
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("Control plane did not start")
                    await asyncio.sleep(0.1)
            capture = Path(os.getenv("K8S_DSH_BROWSER_CAPTURE_DIR", str(tmp_path))) / f"native-{role}.png"
            run = await asyncio.create_subprocess_exec("node", str(Path(__file__).with_name("native-console-browser.mjs")),
                env={**os.environ, "K8S_DSH_BROWSER_ROLE": role, "K8S_DSH_BROWSER_CAPTURE": str(capture)})
            try:
                async with asyncio.timeout(70):
                    assert await run.wait() == 0
            finally:
                if run.returncode is None:
                    run.kill()
                    await run.wait()
        finally:
            server.should_exit = True
            await task
