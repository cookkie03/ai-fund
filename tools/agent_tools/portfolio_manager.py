"""Tools of the Portfolio Manager."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from scheduling.tasks import clamp_schedule_date, next_session_day
from tools import schemas

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_portfolio_manager_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Portfolio Manager."""
    def handle_decide_proposal(proposal_id: int, action: str, reason: str, when: str | None = None) -> dict[str, Any]:
        row = env.db.connection.execute("SELECT cycle_id FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
        if action == "accept" and (cycle_id is None or not row or row["cycle_id"] != cycle_id):
            raise ValueError("Accept requires the proposal's active supervised cycle")
        return env.decide_proposal(proposal_id, action, reason, when, agent_name)

    def handle_read_proposals(status: str | None = "pending", ticker: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        query = "SELECT * FROM proposals WHERE (? IS NULL OR status=?) AND (? IS NULL OR ticker=?) ORDER BY id DESC LIMIT ?"
        ticker = ticker.upper().strip() if ticker else None
        rows = env.db.connection.execute(query, (status, status, ticker, ticker, min(max(limit, 1), 500))).fetchall()
        return [dict(row) for row in rows]

    tools.append(make_tool(name="read_proposals", description="Read open portfolio proposals.",
                           input_model=schemas.ReadProposalsInput, handler=handle_read_proposals,
                           agent_name=agent_name, chat_id=chat_id))
    tools.append(make_tool(name="decide_proposal", description="Decide a pending ticker proposal.",
                           input_model=schemas.DecideProposalInput, handler=handle_decide_proposal,
                           agent_name=agent_name, chat_id=chat_id))

    def handle_read_draft(ticker: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        state = env._get_or_create_ticker_state(sym)
        env._recompute_draft_if_possible(sym, state)
        return {"ticker": sym, "draft": state.get("draft")}

    tools.append(
        make_tool(
            name="read_draft",
            description="Read the current computed order draft for a ticker.",
            input_model=schemas.ReadDraftInput,
            handler=handle_read_draft,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_schedule_next_check(
        ticker: str, when: str, note: str = ""
    ) -> dict[str, Any]:
        sym = ticker.upper().strip()
        try:
            requested_dt = datetime.fromisoformat(when.replace("Z", "+00:00"))
        except Exception as exc:
            raise ValueError(f"Invalid ISO datetime format for 'when': {when}") from exc

        if requested_dt.tzinfo is None:
            requested_dt = requested_dt.replace(tzinfo=UTC)

        clamped_dt = clamp_schedule_date(
            requested=requested_dt,
            now=env.get_now(),
            min_trading_days=env.min_trading_days,
            max_trading_days=env.max_trading_days,
            calendar=env.calendar,
            first_day=next_session_day(env.get_now(), env.calendar),
        )
        clamped_iso = clamped_dt.isoformat().replace("+00:00", "Z")
        task_id = env.db.enqueue_scheduled_task(
            agent=agent_name,
            chat=sym,
            when_ts=clamped_iso,
            source="agent",
            reason=note.strip() or f"Next check on {sym}",
            data={"ticker": sym},
        )
        return {
            "status": "scheduled",
            "task_id": task_id,
            "ticker": sym,
            "when": clamped_iso,
            "note": note,
        }

    tools.append(
        make_tool(
            name="schedule_next_check",
            description=(
                "Schedule the mandatory future check task on a ticker before deciding."
            ),
            input_model=schemas.ScheduleNextCheckInput,
            handler=handle_schedule_next_check,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_accept_order(ticker: str, action: str, reason: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        act = action.lower().strip()
        if act not in ("buy", "sell"):
            raise ValueError(f"Invalid action: {action}. Must be 'buy' or 'sell'")

        # PM decision requires a future scheduled task
        if not env._has_future_scheduled_task(sym):
            raise ValueError(
                f"PM decision on {sym} requires a future scheduled task. "
                "Call schedule_next_check first."
            )

        if act == "sell":
            positions = env.broker_reader.get_positions()
            matching = any(
                (
                    getattr(p, "symbol", "")
                    if hasattr(p, "symbol")
                    else p.get("symbol", "")
                ).upper()
                == sym
                for p in positions
            )
            if not matching:
                raise ValueError(
                    f"Cannot accept sell order: no open position found for {sym}"
                )

        state = env._get_or_create_ticker_state(sym)
        state["decision"] = {
            "action": act,
            "reason": reason.strip(),
            "decided_ts": env._now_iso(),
            "status": "accepted",
        }
        env.db.set_ticker_state(sym, state, updated_ts=env._now_iso())

        # Notify callback (records intent, does NOT talk to broker)
        if env.on_accept is not None:
            env.on_accept(sym, act, reason.strip())

        return {
            "status": "accepted",
            "ticker": sym,
            "action": act,
            "reason": reason.strip(),
            "draft": state.get("draft"),
        }

    tools.append(
        make_tool(
            name="accept_order",
            description=(
                "Accept an order draft for execution (records decision and intent; "
                "requires a future scheduled check task; does not submit orders to broker)."
            ),
            input_model=schemas.AcceptOrderInput,
            handler=handle_accept_order,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_defer(ticker: str, reason: str) -> dict[str, Any]:
        sym = ticker.upper().strip()

        # PM decision requires a future scheduled task
        if not env._has_future_scheduled_task(sym):
            raise ValueError(
                f"PM decision on {sym} requires a future scheduled task. "
                "Call schedule_next_check first."
            )

        state = env._get_or_create_ticker_state(sym)
        state["decision"] = {
            "action": "defer",
            "reason": reason.strip(),
            "decided_ts": env._now_iso(),
            "status": "deferred",
        }
        env.db.set_ticker_state(sym, state, updated_ts=env._now_iso())
        return {"status": "deferred", "ticker": sym, "reason": reason.strip()}

    tools.append(
        make_tool(
            name="defer",
            description=(
                "Defer decision on a ticker to the next scheduled check "
                "(requires a future scheduled check task)."
            ),
            input_model=schemas.DeferInput,
            handler=handle_defer,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
