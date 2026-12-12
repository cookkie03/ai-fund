"""Bridge tools that act without moving capital: messages to agents, watchlist, dossier notes, tasks, refreshes and annotations."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from runtime.commands import (
    AddDossierNote,
    AddWatchlist,
    EnqueueTask,
    MarkInboxRead,
    RefreshData,
    RemoveWatchlist,
    UpsertAnnotation,
)
from runtime.handlers import (
    handle_add_dossier_note,
    handle_add_watchlist,
    handle_enqueue_task,
    handle_mark_inbox_read,
    handle_refresh_data,
    handle_remove_watchlist,
    handle_strike_annotation,
    handle_upsert_annotation,
)
from scheduling.tasks import TaskSource
from tools import bridge_schemas

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def add_bridge_action_tools(conversation_id: Any, db: Any, make_tool: Any, runtime: Any, tools: Any) -> None:
    """Bridge tools that act without moving capital: messages to agents, watchlist, dossier notes, tasks, refreshes and annotations."""
    def h_message_agent(agent: str, topic: str, text: str) -> dict[str, Any]:
        target_agent = agent.strip().lower()
        topic_name = topic.strip()
        body = text.strip()
        now_iso = runtime.office.get_now_iso()

        with db.transaction():
            chat_id = db.get_or_create_chat(target_agent, topic_name)
            msg_id = db.append_message(
                chat_id=chat_id,
                author="bridge",
                text=f"[On behalf of Luca]\n{body}",
                kind="original",
                ts=now_iso,
            )
            # Subscribe to agent response relay
            db.subscribe_bridge_relay(
                agent=target_agent,
                topic=topic_name,
                conversation_id=conversation_id,
                ts=now_iso,
            )

            # Rule: Message to PM enqueues a Scheduled task
            if runtime.office._is_pm_agent(target_agent):
                task_id = db.enqueue_scheduled_task(
                    agent="portfolio_manager",
                    chat=topic_name.upper(),
                    when_ts=now_iso,
                    source=TaskSource.MANUAL.value,
                    reason=body,
                    data={"ticker": topic_name.upper(), "from_bridge": True},
                )
                if runtime.event_log:
                    runtime.event_log.append(
                        "task.enqueued",
                        f"task:{task_id}",
                        {
                            "task_id": task_id,
                            "agent": "portfolio_manager",
                            "ticker": topic_name.upper(),
                            "reason": body,
                        },
                        actor="bridge",
                    )
            return {
                "status": "delivered",
                "chat_id": chat_id,
                "message_id": msg_id,
                "agent": target_agent,
                "topic": topic_name,
            }

    tools.append(
        make_tool(
            "message_agent",
            "Send a message to an agent on behalf of Luca. Any reply will automatically relay into this conversation.",
            bridge_schemas.MessageAgentInput,
            h_message_agent,
        )
    )

    def h_add_watchlist(ticker: str, note: str | None = None) -> dict[str, Any]:
        cmd = AddWatchlist(ticker=ticker, note=note)
        res = handle_add_watchlist(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "add_watchlist",
            "Add a ticker to the active watchlist.",
            bridge_schemas.AddWatchlistInput,
            h_add_watchlist,
        )
    )

    def h_remove_watchlist(ticker: str) -> dict[str, Any]:
        cmd = RemoveWatchlist(ticker=ticker)
        res = handle_remove_watchlist(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "remove_watchlist",
            "Remove a ticker from the active watchlist.",
            bridge_schemas.RemoveWatchlistInput,
            h_remove_watchlist,
        )
    )

    def h_add_dossier_note(ticker: str, text: str) -> dict[str, Any]:
        signed_text = f"[Bridge for Luca] {text.strip()}"
        cmd = AddDossierNote(ticker=ticker, text=signed_text)
        res = handle_add_dossier_note(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "add_dossier_note",
            "Add an authoritative note to a ticker dossier signed 'Bridge for Luca'.",
            bridge_schemas.AddDossierNoteInput,
            h_add_dossier_note,
        )
    )

    def h_enqueue_task(
        agent: str, ticker: str, reason: str, when_ts: str | None = None
    ) -> dict[str, Any]:
        cmd = EnqueueTask(agent=agent, ticker=ticker, reason=reason, when_ts=when_ts)
        res = handle_enqueue_task(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "enqueue_task",
            "Enqueue a new Scheduled task for an agent.",
            bridge_schemas.EnqueueTaskInput,
            h_enqueue_task,
        )
    )

    def h_refresh_data(kinds: list[str] | None = None, force: bool = False) -> dict[str, Any]:
        cmd = RefreshData(kinds=kinds, force=force)
        res = handle_refresh_data(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "refresh_data",
            "Trigger background pre-fetch / refresh of market and portfolio data.",
            bridge_schemas.RefreshDataInput,
            h_refresh_data,
        )
    )

    def h_upsert_annotation(
        id: str,
        ticker: str,
        drawing: dict[str, Any],
        timeframe: str | None = None,
        status: str = "active",
    ) -> dict[str, Any]:
        cmd = UpsertAnnotation(
            id=id, ticker=ticker, drawing=drawing, timeframe=timeframe, status=status  # type: ignore[arg-type]
        )
        res = handle_upsert_annotation(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "upsert_annotation",
            "Create or update a chart annotation or drawing.",
            bridge_schemas.UpsertAnnotationInput,
            h_upsert_annotation,
        )
    )

    def h_strike_annotation(id: str, ticker: str) -> dict[str, Any]:
        from runtime.commands import StrikeAnnotation

        cmd = StrikeAnnotation(id=id, ticker=ticker)
        res = handle_strike_annotation(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "strike_annotation",
            "Cross out / strike an existing chart annotation.",
            bridge_schemas.StrikeAnnotationInput,
            h_strike_annotation,
        )
    )

    def h_mark_inbox_read(item_id: int) -> dict[str, Any]:
        cmd = MarkInboxRead(item_id=item_id)
        res = handle_mark_inbox_read(runtime._ctx, cmd, actor="bridge")
        return {"ok": res.ok, "data": res.data, "reasons": res.reasons}

    tools.append(
        make_tool(
            "mark_inbox_read",
            "Mark an inbox item as read.",
            bridge_schemas.MarkInboxReadInput,
            h_mark_inbox_read,
        )
    )

