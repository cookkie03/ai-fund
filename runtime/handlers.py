"""Command handlers for tasks, chat, dossier, watchlist, annotations, data refresh, inbox and alerts."""

from __future__ import annotations

import json
import logging
import threading
from datetime import UTC
from typing import TYPE_CHECKING, Any

from runtime.commands import (
    AddDossierNote,
    AddWatchlist,
    ChangeTask,
    CommandResult,
    DecideProposal,
    EnqueueTask,
    IngestAlert,
    MarkInboxRead,
    RefreshData,
    RemoveWatchlist,
    ReviewTrade,
    Say,
    StrikeAnnotation,
    UpsertAnnotation,
)
from scheduling.tasks import TaskSource
from tools.watchlist import add_to_watchlist, remove_from_watchlist

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from runtime.command_dispatch import RuntimeContext


def handle_enqueue_task(ctx: RuntimeContext, cmd: EnqueueTask, actor: str) -> CommandResult:
    ticker = cmd.ticker.upper().strip()
    agent = cmd.agent.strip()
    reason = cmd.reason.strip()
    when_ts = cmd.when_ts.strip() if cmd.when_ts else ctx.office.get_now_iso()

    with ctx.office.db.transaction():
        task_id = ctx.office.db.enqueue_scheduled_task(
            agent=agent,
            chat=ticker,
            when_ts=when_ts,
            source=TaskSource.MANUAL.value,
            reason=reason,
            data={"ticker": ticker, "manual": True},
        )

        ctx.event_log.append(
            type="task.enqueued",
            subject=f"task:{task_id}",
            payload={
                "task_id": task_id,
                "agent": agent,
                "ticker": ticker,
                "reason": reason,
                "when_ts": when_ts,
            },
            actor=actor,
        )

    return CommandResult(ok=True, data={"task_id": task_id, "due": when_ts})


def handle_change_task(ctx: RuntimeContext, cmd: ChangeTask, actor: str) -> CommandResult:
    """Cancel, start now or move a task still in the queue; a task that has started is left alone."""
    db = ctx.office.db
    task = db.get_scheduled_task(cmd.task_id)
    if task is None:
        return CommandResult(ok=False, reasons=[f"Task {cmd.task_id} does not exist."])
    if cmd.action == "cancel" and task["source"] == TaskSource.TRADE_REVIEW.value:
        return CommandResult(ok=False, reasons=["The review of a closed trade cannot be cancelled: the next start would queue it again."])
    when = cmd.when_ts.astimezone(UTC).isoformat().replace("+00:00", "Z") if cmd.when_ts else ctx.office.get_now_iso()
    if cmd.action == "move" and cmd.when_ts <= ctx.office.get_now():
        return CommandResult(ok=False, reasons=["The new time is already past."])

    with db.transaction():
        changed = db.cancel_pending_task(cmd.task_id) if cmd.action == "cancel" else db.move_pending_task(cmd.task_id, when)
        if not changed:
            status = db.get_scheduled_task(cmd.task_id)["status"]
            return CommandResult(ok=False, reasons=[f"Task {cmd.task_id} is not in the queue any more: {status}."])
        ctx.event_log.append(
            type="task.cancelled" if cmd.action == "cancel" else "task.moved",
            subject=f"task:{cmd.task_id}",
            payload={"task_id": cmd.task_id, "when_ts": None if cmd.action == "cancel" else when},
            actor=actor,
        )
    return CommandResult(ok=True, data={"task_id": cmd.task_id})


def handle_say(ctx: RuntimeContext, cmd: Say, actor: str) -> CommandResult:
    agent = cmd.agent.strip()
    chat = cmd.chat.strip()
    text = cmd.text.strip()
    now_iso = ctx.office.get_now_iso()

    data: dict[str, Any] = {}
    with ctx.office.db.transaction():
        chat_id = ctx.office.db.get_or_create_chat(agent, chat)
        msg_id = ctx.office.db.append_message(
            chat_id=chat_id,
            author="user",
            text=text,
            kind="original",
            ts=now_iso,
        )

        ctx.event_log.append(
            type="message.appended",
            subject=f"chat:{chat_id}",
            payload={
                "chat_id": chat_id,
                "message_id": msg_id,
                "agent": agent,
                "topic": chat,
                "text": text,
            },
            actor=actor,
        )
        data = {"message_id": msg_id, "chat_id": chat_id}

        # Business rule: a message to PM enqueues a Scheduled task
        if ctx.office._is_pm_agent(agent):
            task_id = ctx.office.db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=chat.upper(),
                when_ts=now_iso,
                source=TaskSource.MANUAL.value,
                reason=text,
                data={"ticker": chat.upper(), "from_user_say": True},
            )
            ctx.event_log.append(
                type="task.enqueued",
                subject=f"task:{task_id}",
                payload={
                    "task_id": task_id,
                    "agent": "portfolio_manager",
                    "ticker": chat.upper(),
                    "reason": text,
                },
                actor=actor,
            )
            data["task_id"] = task_id

    return CommandResult(ok=True, data=data)


def handle_add_dossier_note(ctx: RuntimeContext, cmd: AddDossierNote, actor: str) -> CommandResult:
    from uuid import uuid4

    text = cmd.text.strip()
    if not text:
        return CommandResult(ok=False, reasons=["Note text is required"])
    ticker = cmd.ticker.upper()
    ts = ctx.office.get_now_iso()
    note = {"id": str(uuid4()), "author": actor, "text": text, "ts": ts}
    version = ctx.office.db.write_dossier_section(ticker, "notes", note, actor, ts)
    return CommandResult(ok=True, data={"ticker": ticker, "version": version, "note": note})


def handle_review_trade(ctx: RuntimeContext, cmd: ReviewTrade, actor: str) -> CommandResult:
    """Store Luca's review of a closed trade next to the agent's, which it never changes or delays."""
    if actor != "cockpit":
        return CommandResult(ok=False, reasons=["This review is signed by Luca: only the cockpit can add it"])
    db = ctx.office.db
    with db.transaction():
        trades = db.closed_trades(trade_id=cmd.trade_id)
        if not trades:
            return CommandResult(ok=False, reasons=[f"Trade #{cmd.trade_id} does not exist or is still open"])
        lesson = (cmd.lesson or "").strip() or None
        version = db.insert_trade_review(
            cmd.trade_id, "luca", cmd.decision_quality, cmd.reasoning.strip(), lesson, {}, ctx.office.get_now_iso()
        )
        ctx.event_log.append(
            type="trade.reviewed",
            subject=f"trade:{cmd.trade_id}",
            payload={"trade_id": cmd.trade_id, "ticker": trades[0]["ticker"], "decision_quality": cmd.decision_quality},
            actor="luca",
        )
    return CommandResult(ok=True, data={"trade_id": cmd.trade_id, "version": version})


def handle_decide_proposal(ctx: RuntimeContext, cmd: DecideProposal, actor: str) -> CommandResult:
    if not cmd.confirm:
        return CommandResult(ok=False, reasons=["decide_proposal requires confirm: true"])
    try:
        env = ctx.office.get_env(None)
        if cmd.action == "accept":
            with ctx.office.db.transaction():
                proposal = ctx.office.db.connection.execute("SELECT * FROM proposals WHERE id = ?", (cmd.proposal_id,)).fetchone()
                if not proposal or ctx.office.db.get_active_cycle(proposal["ticker"]) is not None:
                    raise ValueError("Cannot accept an unknown proposal or while its ticker cycle is active")
                res = env.decide_proposal(cmd.proposal_id, cmd.action, cmd.reason, cmd.when, actor)
                ctx.office.db.connection.execute("UPDATE proposals SET status='processing' WHERE id=?", (cmd.proposal_id,))
        else:
            res = env.decide_proposal(cmd.proposal_id, cmd.action, cmd.reason, cmd.when, actor)
        if cmd.action != "accept":
            return CommandResult(ok=True, data=res)
        row = ctx.office.db.connection.execute("SELECT * FROM proposals WHERE id=?", (cmd.proposal_id,)).fetchone()
        ticker = row["ticker"]
        from workflows.cycle import CycleRunner

        runner = CycleRunner(db=ctx.office.db, backend=ctx.office.backend, env=env,
            order_flow=ctx.office.order_flow, clock=ctx.office.clock, settings=ctx.office.settings,
            registry=ctx.office.registry, ticker=ticker, cycle_id=row["cycle_id"] or 0,
            sleep_fn=ctx.office.sleep_fn, event_log=ctx.office.event_log)
        outcome = runner._process_order_flow(
            row["direction"], {"draft": env.current_draft(ticker).get("draft")}, cmd.proposal_id
        )
        runner._ensure_future_scheduled_task()
        if outcome.is_submitted or outcome.is_pending or outcome.is_queued:
            ctx.office.db.connection.execute("UPDATE proposals SET status='accepted' WHERE id=? AND status='processing'", (cmd.proposal_id,))
            ctx.office.db.write_dossier_section(ticker, "risk", {"verdict": "approved", "rationale": "Risk Gate passed", "guardrails": []}, "risk_gate", ctx.office.get_now_iso())
            return CommandResult(ok=True, data={**res, "order_id": outcome.order_id})
        reason = "; ".join(outcome.reasons) or outcome.status
        ctx.office.db.connection.execute("UPDATE proposals SET status='deferred' WHERE id=? AND status='processing'", (cmd.proposal_id,))
        ctx.office.db.write_dossier_section(ticker, "status", "monitoring", "risk_gate", ctx.office.get_now_iso())
        ctx.office.db.write_dossier_section(ticker, "risk", {"verdict": "declined", "rationale": reason,
            "guardrails": []}, "risk_gate", ctx.office.get_now_iso())
        return CommandResult(ok=False, reasons=[reason])
    except Exception as exc:
        if cmd.action == "accept":
            ctx.office.db.connection.execute("UPDATE proposals SET status='deferred' WHERE id=? AND status='processing'", (cmd.proposal_id,))
        return CommandResult(ok=False, reasons=[str(exc)])


def handle_add_watchlist(ctx: RuntimeContext, cmd: AddWatchlist, actor: str) -> CommandResult:
    ticker = cmd.ticker.upper().strip()
    note = (cmd.note or "").strip() or f"Added by {actor}"
    ticker = add_to_watchlist(
        ctx.office.db,
        ctx.event_log,
        ticker,
        reason=note,
        actor=actor,
        added_ts=ctx.office.get_now_iso(),
    )
    return CommandResult(ok=True, data={"ticker": ticker})


def handle_remove_watchlist(ctx: RuntimeContext, cmd: RemoveWatchlist, actor: str) -> CommandResult:
    ticker = cmd.ticker.upper().strip()
    try:
        ok = remove_from_watchlist(
            ctx.office.db,
            ctx.event_log,
            ticker,
            reason=f"Removed by {actor}",
            actor=actor,
        )
    except ValueError as exc:
        return CommandResult(ok=False, reasons=[str(exc)], data={"ticker": ticker})
    return CommandResult(ok=ok, data={"ticker": ticker})


def handle_upsert_annotation(
    ctx: RuntimeContext, cmd: UpsertAnnotation, actor: str
) -> CommandResult:
    conn = ctx.office.db.connection
    existing = conn.execute("SELECT * FROM chart_annotations WHERE id = ?", (cmd.id,)).fetchone()
    if existing and existing["status"] == "struck":
        return CommandResult(ok=False, reasons=["Annotation is struck"])
    ticker = cmd.ticker.strip().upper()
    if existing and existing["ticker"] == ticker and existing["timeframe"] == cmd.timeframe and json.loads(existing["drawing_json"]) == cmd.drawing:
        return CommandResult(ok=True, data={"id": cmd.id})
    now = ctx.office.get_now_iso()
    conn.execute(
        """INSERT INTO chart_annotations (id, ticker, timeframe, drawing_json, author, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        ticker=excluded.ticker, timeframe=excluded.timeframe, drawing_json=excluded.drawing_json,
        updated_at=excluded.updated_at""",
        (cmd.id, ticker, cmd.timeframe, json.dumps(cmd.drawing), actor, now, now),
    )
    ctx.event_log.append(
        type="annotation.updated" if existing else "annotation.created",
        subject=f"annotation:{cmd.id}",
        payload={"id": cmd.id, "ticker": ticker},
        actor=actor,
    )
    return CommandResult(ok=True, data={"id": cmd.id})


def handle_strike_annotation(
    ctx: RuntimeContext, cmd: StrikeAnnotation, actor: str
) -> CommandResult:
    conn = ctx.office.db.connection
    existing = conn.execute(
        "SELECT ticker, status FROM chart_annotations WHERE id = ?", (cmd.id,)
    ).fetchone()
    if not existing:
        return CommandResult(ok=False, reasons=["Annotation not found"])
    if existing["status"] == "active":
        now = ctx.office.get_now_iso()
        conn.execute(
            "UPDATE chart_annotations SET status='struck', struck_by=?, struck_at=?, updated_at=? WHERE id=?",
            (actor, now, now, cmd.id),
        )
        ctx.event_log.append(
            type="annotation.struck",
            subject=f"annotation:{cmd.id}",
            payload={"id": cmd.id, "ticker": existing["ticker"]},
            actor=actor,
        )
    return CommandResult(ok=True, data={"id": cmd.id})


def handle_refresh_data(ctx: RuntimeContext, cmd: RefreshData, actor: str) -> CommandResult:
    def _run_refresh():
        try:
            result = ctx.office.refresh_data(force=cmd.force, kinds=cmd.kinds) or {}
            with ctx.office.db.transaction():
                ctx.event_log.append(
                    type="data.refreshed",
                    subject="data",
                    payload={"kinds": cmd.kinds, "force": cmd.force, "count": len(result)},
                    actor=actor,
                )
        except Exception as exc:
            logger.exception("Async refresh_data failed: %s", exc)

    thread = threading.Thread(target=_run_refresh, daemon=True, name="refresh-data-worker")
    thread.start()
    return CommandResult(ok=True, data={"status": "accepted", "kinds": cmd.kinds})


def handle_mark_inbox_read(ctx: RuntimeContext, cmd: MarkInboxRead, actor: str) -> CommandResult:
    with ctx.office.db.transaction():
        ctx.office.db.mark_inbox_read(cmd.item_id)
        ctx.event_log.append(
            type="inbox.changed",
            subject=f"inbox:{cmd.item_id}",
            payload={"item_id": cmd.item_id, "read": True},
            actor=actor,
        )
    return CommandResult(ok=True, data={"item_id": cmd.item_id})


def handle_ingest_alert(ctx: RuntimeContext, cmd: IngestAlert, actor: str) -> CommandResult:
    task_id = ctx.office.ingest_external_alert(
        alert_type=cmd.source,
        ticker=cmd.ticker,
        reason=cmd.reason,
        data=cmd.data,
    )
    with ctx.office.db.transaction():
        ctx.event_log.append(
            type="task.enqueued",
            subject=f"task:{task_id}",
            payload={
                "task_id": task_id,
                "ticker": cmd.ticker,
                "source": cmd.source,
                "reason": cmd.reason,
            },
            actor=actor,
        )
    return CommandResult(ok=True, data={"task_id": task_id})


# --- Bridge & Briefing Command Handlers ---


