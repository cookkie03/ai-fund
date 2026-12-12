"""Bridge tool catalog: the audited tool wrapper and assembly of read, action and capital tools."""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from runtime.bridge_action_tools import add_bridge_action_tools
from runtime.bridge_capital_tools import add_bridge_capital_tools
from runtime.bridge_read_tools import add_bridge_read_tools, to_plain
from tools import schemas

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)





def build_bridge_tools(
    runtime: Runtime,
    conversation_id: int,
    on_action_proposed: Callable[[int], None] | None = None,
) -> list[ToolSpec]:
    """Build the complete, validated tool catalog for the Bridge Agent in a conversation."""
    db = runtime.office.db
    read = runtime.read
    tools: list[ToolSpec] = []

    def make_tool(
        name: str,
        description: str,
        input_model: type[schemas.BaseModel],
        handler: Callable[..., Any],
    ) -> ToolSpec:
        def wrapped(**kwargs: Any) -> Any:
            started = time.monotonic()
            now_iso = runtime.office.get_now_iso()
            if getattr(db, "event_log", None):
                db.event_log.append(
                    "tool.started",
                    f"tool:bridge:{name}",
                    {
                        "agent": "bridge",
                        "tool": name,
                        "conversation_id": conversation_id,
                        "params": to_plain(kwargs),
                        "ts": now_iso,
                    },
                    actor="bridge",
                )
            try:
                res = handler(**kwargs)
                dur = int((time.monotonic() - started) * 1000)
                db.log_tool_call(
                    agent="bridge",
                    tool=name,
                    params=to_plain(kwargs),
                    result=to_plain(res),
                    error=None,
                    chat_id=None,
                    ts=now_iso,
                    duration_ms=dur,
                )
                if getattr(db, "event_log", None):
                    db.event_log.append(
                        "tool.finished",
                        f"tool:bridge:{name}",
                        {
                            "agent": "bridge",
                            "tool": name,
                            "conversation_id": conversation_id,
                            "duration_ms": dur,
                            "success": True,
                            "error": None,
                            "ts": now_iso,
                        },
                        actor="bridge",
                    )
                return res
            except Exception as exc:
                err_msg = str(exc)
                dur = int((time.monotonic() - started) * 1000)
                db.log_tool_call(
                    agent="bridge",
                    tool=name,
                    params=to_plain(kwargs),
                    result={},
                    error=err_msg,
                    chat_id=None,
                    ts=now_iso,
                    duration_ms=dur,
                )
                if getattr(db, "event_log", None):
                    db.event_log.append(
                        "tool.finished",
                        f"tool:bridge:{name}",
                        {
                            "agent": "bridge",
                            "tool": name,
                            "conversation_id": conversation_id,
                            "duration_ms": dur,
                            "success": False,
                            "error": err_msg,
                            "ts": now_iso,
                        },
                        actor="bridge",
                    )
                raise

        return ToolSpec(
            name=name,
            description=description,
            input_model=input_model,
            fn=wrapped,
        )

    # -------------------------------------------------------------------------
    # 1. READ TOOLS (Compact outputs)
    # -------------------------------------------------------------------------

    add_bridge_read_tools(make_tool, read, runtime, tools)
    # -------------------------------------------------------------------------
    # 2. AGENT MESSAGING (message_agent)
    # -------------------------------------------------------------------------

    add_bridge_action_tools(conversation_id, db, make_tool, runtime, tools)
    # -------------------------------------------------------------------------
    # 3. ACTIONS WITHOUT CAPITAL (Executed immediately with actor="bridge")
    # -------------------------------------------------------------------------

    # -------------------------------------------------------------------------
    # 4. CAPITAL ACTIONS (ONLY PROPOSED, NEVER DIRECTLY EXECUTED)
    # -------------------------------------------------------------------------

    add_bridge_capital_tools(conversation_id, db, make_tool, on_action_proposed, runtime, tools)
    return tools
