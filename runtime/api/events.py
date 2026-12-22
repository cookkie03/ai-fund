"""GET /v1/events: the server-sent event stream with replay from Last-Event-ID."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import TYPE_CHECKING, Any

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse

if TYPE_CHECKING:
    from runtime.events import Event

logger = logging.getLogger(__name__)

# How often an open stream checks that its session still exists (logout, expiry, password reset).
AUTH_RECHECK_SECONDS = 15.0


def register_event_routes(app: FastAPI, _resolve_runtime: Any, verify_auth: Any) -> tuple[Any, ...]:
    """GET /v1/events: the server-sent event stream with replay from Last-Event-ID."""
    @app.get("/v1/events", dependencies=[Depends(verify_auth)])
    async def stream_events(request: Request) -> StreamingResponse:
        after_param = request.query_params.get("after")
        last_id_hdr = request.headers.get("Last-Event-ID")
        start = after_param if after_param is not None else (last_id_hdr or None)
        try:
            after_id = None if start is None else int(start)
        except ValueError:
            raise HTTPException(status_code=422, detail="The event to start from must be a number") from None

        rt = _resolve_runtime(request)
        queue: asyncio.Queue[Event | None] = asyncio.Queue(maxsize=100)
        loop = asyncio.get_running_loop()

        def _on_bus_event(event: Event) -> None:
            def _put():
                try:
                    queue.put_nowait(event)
                except asyncio.QueueFull:
                    # Client is too slow: push None sentinel to trigger disconnect and client replay
                    try:
                        queue.put_nowait(None)
                    except asyncio.QueueFull:
                        pass

            loop.call_soon_threadsafe(_put)

        async def event_generator():
            rt.bus.add_listener(_on_bus_event)
            rt.sse_clients += 1
            seen_ids: set[int] = set()
            last_auth_check = time.monotonic()
            try:
                # 1. Replay past events
                if after_id is not None:
                    past_events = await asyncio.to_thread(
                        rt.event_log.since, after_id=after_id
                    )
                    for pe in past_events:
                        seen_ids.add(pe.id)
                        payload_json = json.dumps(pe.payload, default=str)
                        yield f"id: {pe.id}\nevent: {pe.type}\ndata: {payload_json}\n\n"

                # 2. Async queue consumer without blocking threadpool
                while True:
                    if await request.is_disconnected():
                        break
                    if time.monotonic() - last_auth_check >= AUTH_RECHECK_SECONDS:
                        try:
                            await verify_auth(request)
                        except HTTPException:
                            break
                        last_auth_check = time.monotonic()
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=15.0)
                        if event is None:
                            # Queue was full: close connection so client reconnects with Last-Event-ID
                            logger.warning(
                                "SSE queue full for client, closing connection to force replay"
                            )
                            break
                        if event.id in seen_ids:
                            continue
                        seen_ids.add(event.id)
                        payload_json = json.dumps(event.payload, default=str)
                        yield f"id: {event.id}\nevent: {event.type}\ndata: {payload_json}\n\n"
                    except TimeoutError:
                        yield ": ping\n\n"
            finally:
                rt.bus.remove_listener(_on_bus_event)
                rt.sse_clients -= 1

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
        )

    return stream_events,
