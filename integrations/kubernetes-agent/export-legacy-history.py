"""Export work-order Agent history from a read-only PostgreSQL snapshot."""

import argparse
import asyncio
from collections import Counter
import json
import os
from pathlib import Path
import tempfile

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine


WORK_ORDER_HISTORY = text(
    """
WITH work_orders AS (
  SELECT id, work_order_id, authorized_scope, created_at
  FROM agent_sessions WHERE session_type = 'work_order'
)
SELECT document FROM (
  SELECT s.id AS session_id, 0 AS rank, s.created_at, 0 AS sequence,
      jsonb_build_object('type', 'session', 'id', s.id, 'order_id', s.work_order_id,
        'scope', s.authorized_scope, 'created_at', s.created_at) AS document
  FROM work_orders s
  UNION ALL
  SELECT r.session_id, 1, r.created_at, 0,
      jsonb_build_object('type', 'run', 'id', r.id, 'session_id', r.session_id,
        'state', r.status, 'input', r.input_request, 'result', r.result,
        'error_code', r.error_code, 'attempts', r.attempts, 'created_at', r.created_at,
        'finished_at', r.finished_at)
  FROM analysis_runs r JOIN work_orders s ON s.id = r.session_id
  UNION ALL
  SELECT m.session_id, 2, m.created_at, m.sequence,
      jsonb_build_object('type', 'message', 'session_id', m.session_id, 'run_id', m.run_id,
        'role', m.role, 'content', m.content, 'sequence', m.sequence, 'created_at', m.created_at)
  FROM agent_messages m JOIN work_orders s ON s.id = m.session_id
) history ORDER BY session_id, rank, sequence, created_at
"""
)


async def export_history(database_url, destination):
    engine = create_async_engine(database_url, echo=False)
    temporary = None
    counts = Counter(session=0, run=0, message=0)
    try:
        async with engine.connect() as connection:
            connection = await connection.execution_options(
                isolation_level="REPEATABLE READ", postgresql_readonly=True
            )
            async with connection.begin():
                await connection.execute(text("SET LOCAL TIME ZONE 'UTC'"))
                busy = await connection.scalar(
                    text(
                        """
                    SELECT EXISTS (
                        SELECT 1 FROM analysis_runs r JOIN agent_sessions s ON s.id = r.session_id
                        WHERE s.session_type = 'work_order' AND r.status IN ('QUEUED', 'RUNNING')
                    )
                """
                    )
                )
                if busy:
                    raise ValueError("Legacy Agent has queued or running analyses")
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    newline="\n",
                    dir=destination.parent,
                    delete=False,
                ) as output:
                    temporary = Path(output.name)
                    output.write('{"type":"format","version":1}\n')
                    async with connection.stream_scalars(WORK_ORDER_HISTORY) as stream:
                        async for record in stream:
                            output.write(
                                json.dumps(record, ensure_ascii=False, allow_nan=False)
                                + "\n"
                            )
                            counts[record["type"]] += 1
                    output.write(
                        json.dumps({"type": "end", "counts": dict(counts)}) + "\n"
                    )
        os.link(temporary, destination)
        return counts
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    arguments = parser.parse_args()
    url = os.environ.get("KUBERNETES_AGENT_LEGACY_DATABASE_URL", "")
    if not url.startswith("postgresql+asyncpg://"):
        parser.error(
            "Set KUBERNETES_AGENT_LEGACY_DATABASE_URL to a PostgreSQL asyncpg URL"
        )
    try:
        exported = asyncio.run(export_history(url, arguments.destination.resolve()))
    except ValueError as error:
        parser.exit(status=1, message=f"Export failed: {error}\n")
    except Exception as error:
        parser.exit(
            status=1,
            message=f"Export failed ({type(error).__name__}). Check credentials, history schema and destination.\n",
        )
    print(json.dumps(dict(exported)))
