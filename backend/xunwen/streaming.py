"""Shared F2-style task event stream used by import/guide/ask/cards endpoints."""

import asyncio
import json
import re
import time

from fastapi import Request, Response
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from .db import TERMINAL
from .schema import Problem


def events_response(store, task_id: str, request: Request):
    snapshot = store.task(task_id)
    value = request.headers.get("last-event-id", "0")
    if not re.fullmatch(r"[0-9]{1,19}", value) or int(value) > snapshot.last_event_id:
        raise Problem(400, "INVALID_LAST_EVENT_ID", "无效的事件游标")
    cursor = int(value)
    if snapshot.status in TERMINAL and cursor == snapshot.last_event_id:
        return Response(status_code=204)
    return StreamingResponse(
        stream_events(store, task_id, cursor), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def stream_events(store, task_id, cursor):
    heartbeat = time.monotonic() + 15
    while True:
        batch = await run_in_threadpool(store.events, task_id, cursor)
        for cursor, name, data in batch:
            yield f"id: {cursor}\nevent: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
            if name in {"done", "error"}:
                return
        if time.monotonic() >= heartbeat:
            yield ": keep-alive\n\n"
            heartbeat = time.monotonic() + 15
        if not batch:
            await asyncio.sleep(0.25)
