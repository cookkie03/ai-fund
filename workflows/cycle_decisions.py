"""The PM decision of a cycle: clearing the previous one, scheduling the next check and handing accepted drafts to the order flow."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

from execution.earnings_embargo import earnings_fields
from execution.order_draft import OrderDraft, round_to_cents
from execution.order_types import Outcome
from execution.risk_gate import RiskGateContext
from execution.risk_limits import active_gate_enabled, active_gate_limits
from scheduling.tasks import (
    TaskSource,
    add_trading_days,
    clamp_schedule_date,
    ensure_next_check_task,
    market_day,
    next_session_day,
)
from storage.office_db import parse_state_json

logger = logging.getLogger(__name__)


class CycleDecisionsMixin:
    """The PM decision of a cycle: clearing the previous one, scheduling the next check and handing accepted drafts to the order flow."""

    def _ticker_state(self, ticker: str) -> dict[str, Any] | None:
        """The ticker's state document, or None when absent or unreadable.

        An unreadable document is logged and reported to the operator once per cycle: the cycle
        then treats it as empty (no decision, no thesis) instead of failing silently.
        """
        row = self.db.get_ticker_state(ticker)
        if not row or not row.get("state_json"):
            return None
        try:
            state = parse_state_json(row)
        except ValueError as exc:
            reported: set[str] = self.__dict__.setdefault("_corrupt_states_reported", set())
            if ticker not in reported:
                reported.add(ticker)
                logger.error("State of %s is unreadable: %s", ticker, exc)
                self.db.add_inbox(
                    "ticker_state_corrupt",
                    f"The saved state of {ticker} is unreadable ({exc}); this cycle treats it as empty.",
                    ts=self.get_now_iso(),
                )
            return None
        return state if isinstance(state, dict) else None

    def _clear_previous_decision(self) -> None:
        """A decision belongs to its cycle: a new cycle must not inherit the previous one."""
        state = self._ticker_state(self.ticker)
        if state is not None and state.pop("decision", None) is not None:
            self.db.set_ticker_state(self.ticker, state, updated_ts=self.get_now_iso())

    def _pm_has_decided(self) -> bool:
        state = self._ticker_state(self.ticker)
        decision = state.get("decision") if state is not None else None
        return isinstance(decision, dict) and decision.get("status") in ("accepted", "deferred")

    def _ensure_future_scheduled_task(self) -> None:
        now_ts = self.get_now_iso()
        sym = self.ticker.upper().strip()
        first_day = next_session_day(self.get_now(), self.env.calendar)
        # Prefer the investment state's next_check_date (Dynamic Temporal Checkpoint).
        next_check_iso = None
        doc = self._ticker_state(sym)
        thesis = doc.get("thesis") if doc is not None else None
        if isinstance(thesis, dict):
            next_check_iso = thesis.get("next_check_date")

        if next_check_iso:
            # Clamp to the configured min/max trading days and use the Office dedupe seam.
            try:
                requested = datetime.fromisoformat(str(next_check_iso).replace("Z", "+00:00"))
                if requested.tzinfo is None:
                    requested = requested.replace(tzinfo=UTC)
            except ValueError:
                logger.warning("Next check date %r of %s is not a date: checking from now", next_check_iso, sym)
                requested = self.get_now()
            clamped = clamp_schedule_date(
                requested=requested,
                now=self.get_now(),
                min_trading_days=self.env.min_trading_days,
                max_trading_days=self.env.max_trading_days,
                calendar=self.env.calendar,
                first_day=first_day,
            )
            created = ensure_next_check_task(
                self.db, self.event_log, sym, clamped, note=f"Next scheduled check on {sym}"
            )
            if created is not None:
                return

        # Fall back: no check pending for this ticker → schedule next trading day. An alert does not
        # count: only a check ends a buy that was not filled.
        row = self.db.connection.execute(
            """
            SELECT id FROM scheduled_tasks
            WHERE UPPER(chat) = ? AND source = ?
              AND status = 'pending'
              AND when_ts > ?
            LIMIT 1
            """,
            (sym, TaskSource.AGENT.value, now_ts),
        ).fetchone()
        if not row:
            next_date = add_trading_days(first_day, 1, self.env.calendar)
            next_dt = datetime.combine(next_date, datetime.min.time(), tzinfo=UTC)
            next_iso = next_dt.isoformat().replace("+00:00", "Z")
            self.db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=sym,
                when_ts=next_iso,
                source=TaskSource.AGENT.value,
                reason=f"Next scheduled check on {sym}",
                data={"ticker": sym},
            )

    def _record_direct_decision(self, decision: dict[str, Any]) -> int | None:
        """Save the reason of an accept_order/defer on the proposal pending in this cycle.

        Those tools do not name a proposal. Returns its id when the decision follows its direction.
        """
        proposal = self.db.connection.execute(
            "SELECT id, direction FROM proposals WHERE cycle_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
            (self.cycle_id,),
        ).fetchone()
        if proposal is None:
            return None
        self.db.connection.execute(
            "UPDATE proposals SET decision_reason = ? WHERE id = ?", (decision.get("reason"), proposal["id"])
        )
        if decision.get("action") == "defer":
            entry = self.env.entry_of_deferred_buy(proposal["id"])
            self.db.connection.execute("UPDATE proposals SET proposed_entry = ? WHERE id = ?", (entry, proposal["id"]))
        return int(proposal["id"]) if proposal["direction"] == decision.get("action") else None

    def _process_order_flow(self, action: str, state: dict[str, Any], proposal_id: int | None = None) -> Outcome:
        draft_dict = state.get("draft")
        if not draft_dict:
            # The draft is deterministic and computed on demand (read_draft): an accept that
            # arrives before it was persisted must use the same computation, not give up.
            try:
                draft_dict = (self.env.current_draft(self.ticker) or {}).get("draft")
            except Exception:
                logger.exception("Draft not computable for %s", self.ticker)
                draft_dict = None
        if not draft_dict or draft_dict.get("side") != action:
            return Outcome(
                status="deferred",
                reasons=("No valid order draft present in state",),
                action=action,
            )

        draft = OrderDraft(
            symbol=draft_dict["symbol"],
            side=draft_dict["side"],
            entry=round_to_cents(draft_dict["entry"]),
            stop=round_to_cents(draft_dict["stop"]) if draft_dict.get("stop") is not None else None,
            take_profit=(
                round_to_cents(draft_dict["take_profit"])
                if draft_dict.get("take_profit") is not None
                else None
            ),
            quantity=Decimal(str(draft_dict["quantity"])),
            risk_reward=(
                Decimal(str(draft_dict["risk_reward"]))
                if draft_dict.get("risk_reward") is not None
                else None
            ),
            risk_amount=(
                Decimal(str(draft_dict["risk_amount"]))
                if draft_dict.get("risk_amount") is not None
                else None
            ),
            notional=Decimal(str(draft_dict["notional"])),
            atr=Decimal(str(draft_dict["atr"])) if draft_dict.get("atr") is not None else None,
        )

        account = self.env.broker_reader.get_account()
        positions = self.env.broker_reader.get_positions()
        equity_val = getattr(account, "equity", None)
        if equity_val is None and isinstance(account, dict):
            equity_val = account.get("equity")
        equity = Decimal(str(equity_val)) if equity_val is not None else Decimal("0")

        cash_val = getattr(account, "cash", None)
        if cash_val is None and isinstance(account, dict):
            cash_val = account.get("cash")
        cash = Decimal(str(cash_val)) if cash_val is not None else Decimal("0")

        pos_dict: dict[str, Decimal] = {}
        for p in positions:
            sym = getattr(p, "symbol", "") if hasattr(p, "symbol") else p.get("symbol", "")
            mv = getattr(p, "market_value", None)
            if mv is None:
                qty = Decimal(str(getattr(p, "quantity", 0)))
                price = Decimal(
                    str(getattr(p, "current_price", 0) or getattr(p, "average_entry_price", 0))
                )
                mv = qty * price
            pos_dict[sym.upper()] = Decimal(str(mv))

        sector_map: dict[str, str] = {}
        rows = self.db.connection.execute("SELECT symbol, sector FROM securities").fetchall()
        for r in rows:
            if r["sector"]:
                sector_map[r["symbol"].upper()] = r["sector"]

        limits = active_gate_limits(self.db, self.settings.limits)
        enabled = active_gate_enabled(self.db, self.settings.limits)

        gate_ctx = RiskGateContext(
            equity=equity,
            cash=cash,
            positions=pos_dict,
            sector_map=sector_map,
            open_positions_count=len(positions),
            limits=limits,
            enabled=enabled,
            today=market_day(self.get_now()),
            **earnings_fields(self.env.market_data, self.ticker, market_day(self.get_now()), limits),
        )

        return self.order_flow.process_accepted_order(
            ticker=self.ticker,
            action=action,
            draft=draft,
            ctx=gate_ctx,
            proposal_id=proposal_id,
        )
