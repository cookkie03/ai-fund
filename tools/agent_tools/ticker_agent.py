"""Tools of the ticker agent."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_ticker_agent_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the ticker agent."""
    def handle_write_lesson(ticker: str, text: str, exit_reason: str | None = None) -> dict[str, Any]:
        sym = ticker.upper().strip()
        if agent_name != f"ticker:{sym}" or not text.strip() or "\n" in text:
            raise ValueError("Lesson must be one line for your own ticker")
        ts = env._now_iso()
        version = env.db.write_dossier_section(sym, "lessons", {"text": text.strip(),
            "exit_reason": exit_reason}, agent_name, ts)
        return {"ticker": sym, "version": version}

    tools.append(make_tool(name="write_lesson", description="Record a one-line lesson from the previous outcome.",
                           input_model=schemas.WriteLessonInput, handler=handle_write_lesson,
                           agent_name=agent_name, chat_id=chat_id))

    def handle_write_thesis(ticker: str, direction: str, conviction: float,
                            pro: list[str], contro: list[str], time_horizon: str | None = None,
                            catalysts: list[dict] | None = None, next_check_date: str | None = None) -> dict[str, Any]:
        sym = ticker.upper().strip()
        if agent_name != f"ticker:{sym}":
            raise ValueError("Ticker agent can only write its own ticker")
        ts = env._now_iso()
        thesis = {"direction": direction, "conviction": conviction, "pro": pro, "contro": contro,
                  "time_horizon": time_horizon, "catalysts": catalysts or [], "next_check_date": next_check_date,
                  "author": agent_name, "ts": ts}
        version = env.db.write_dossier_section(sym, "thesis", thesis, agent_name, ts)
        return {"ticker": sym, "version": version}

    tools.append(make_tool(name="write_thesis", description="Update your ticker thesis.",
                           input_model=schemas.WriteThesisInput, handler=handle_write_thesis,
                           agent_name=agent_name, chat_id=chat_id))

    def handle_submit_proposal(ticker: str, direction: str, conviction: float, reason: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        if agent_name != f"ticker:{sym}":
            raise ValueError("Ticker agent can only propose for its own ticker")
        if cycle_id is not None:
            waiting = env.db.connection.execute(
                "SELECT a.agent FROM chats a JOIN messages m ON m.chat_id = a.id "
                "WHERE m.author = ? AND m.cycle_id = ? AND a.agent LIKE '%_analyst' "
                "AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.cycle_id = ? AND r.author = a.agent AND r.id > m.id) LIMIT 1",
                (agent_name, cycle_id, cycle_id),
            ).fetchone()
            if waiting:
                raise ValueError(f"Await specialist reply: {waiting['agent']}")
            if direction in ("buy", "sell"):
                # Completeness gate (wiki: Investment State): a trade proposal needs the
                # technical levels and the bear case from this cycle.
                replied = {
                    r["author"] for r in env.db.connection.execute(
                        "SELECT DISTINCT author FROM messages WHERE cycle_id = ? "
                        "AND author IN ('technical_analyst', 'risk_analyst')",
                        (cycle_id,),
                    )
                }
                missing = {"technical_analyst", "risk_analyst"} - replied
                if missing:
                    raise ValueError(
                        "A buy/sell proposal requires the contributions of this cycle from "
                        f"{', '.join(sorted(missing))}: write to them with send_message and "
                        "propose after their reply (hold is always allowed)."
                    )
            existing = env.db.connection.execute(
                "SELECT id FROM proposals WHERE cycle_id=? AND status IN ('pending','accepted') LIMIT 1", (cycle_id,)
            ).fetchone()
            if existing:
                raise ValueError("Cycle already has an open proposal")
        if not reason.strip():
            raise ValueError("Proposal reason is required")
        now = env._now_iso()
        with env.db.transaction():
            # A new proposal supersedes older ones still pending for this ticker.
            env.db.connection.execute(
                "UPDATE proposals SET status = 'deferred', decided_ts = ?, decided_by = 'superseded' "
                "WHERE ticker = ? AND status = 'pending' AND (cycle_id IS NOT ? OR cycle_id IS NULL)",
                (now, sym, cycle_id),
            )
            cursor = env.db.connection.execute(
                "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id) "
                "VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)",
                (sym, agent_name, direction, conviction, now, reason.strip(), cycle_id),
            )
            proposal_id = int(cursor.lastrowid)
            env.db.write_dossier_section(sym, "status", "proposed", agent_name, now)
            state = env._get_or_create_ticker_state(sym)
            coeff = state.get("coefficients", {})
            env.db.write_dossier_section(sym, "proposal", {
                "id": proposal_id, "status": "pending", "k_entry": coeff.get("k_entry"),
                "k_stop": coeff.get("k_stop"), "k_tp": coeff.get("k_tp"),
                "entry_price": None, "stop_price": None, "target_price": None,
                "sizing_fraction": None, "risk_reward": None, "submitted_ts": now,
            }, agent_name, now)
            pm_chat = env.db.get_or_create_chat("portfolio_manager", sym)
            env.db.append_message(chat_id=pm_chat, author=agent_name,
                                   text=f"Proposal #{proposal_id} for {sym}: {reason.strip()}",
                                   cycle_id=cycle_id, ts=now)
            env._increment_cycle_budget(cycle_id, "messages")
            if env.db.event_log is not None:
                env.db.event_log.append("proposal.submitted", f"proposal:{proposal_id}",
                                         {"id": proposal_id, "ticker": sym}, agent_name)
        return {"id": proposal_id, "status": "pending"}

    tools.append(make_tool(name="submit_proposal", description="Submit a proposal to the PM, without placing an order.",
                           input_model=schemas.SubmitProposalInput, handler=handle_submit_proposal,
                           agent_name=agent_name, chat_id=chat_id))
