"""Order-draft recomputation from shared ticker state, PM proposal decisions and cycle budgets."""

from __future__ import annotations

import json
import logging
from datetime import datetime
from decimal import Decimal
from typing import Any

from analysis.indicators import (
    average_true_range,
)
from execution.order_draft import (
    DEFAULT_K_STOP,
    DEFAULT_K_TP,
    DraftNotViable,
    OrderDraftInputs,
    build_order_draft,
    default_k_entry,
)
from scheduling.tasks import clamp_schedule_date, next_session_day

logger = logging.getLogger(__name__)


class DraftingMixin:
    """Order-draft recomputation from shared ticker state, PM proposal decisions and cycle budgets."""

    def decide_proposal(self, proposal_id: int, action: str, reason: str, when: str | None, actor: str) -> dict[str, Any]:
        if action not in ("accept", "defer", "reject", "ask"):
            raise ValueError("Unknown proposal action")
        if not reason.strip():
            raise ValueError("Decision reason is required")
        if action == "defer":
            if not when:
                raise ValueError("Defer requires a future check date")
            requested = datetime.fromisoformat(when.replace("Z", "+00:00"))
            if requested.tzinfo is None:
                raise ValueError("Check date must include a timezone")
            if requested <= self.get_now():
                raise ValueError("Check date must be in the future")
            scheduled = clamp_schedule_date(requested, self.get_now(), self.min_trading_days,
                                            self.max_trading_days, self.calendar,
                                            first_day=next_session_day(self.get_now(), self.calendar))
        now = self._now_iso()
        entry = self.entry_of_deferred_buy(proposal_id) if action == "defer" else None
        with self.db.transaction():
            row = self.db.connection.execute("SELECT * FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
            if not row or row["status"] != "pending":
                raise ValueError("Proposal is not pending")

            status = {"accept": "accepted", "defer": "deferred", "reject": "rejected", "ask": "asked"}[action]
            if action == "accept" and row["direction"] not in ("buy", "sell"):
                raise ValueError("Only buy or sell proposals can be accepted")
            self.db.connection.execute(
                "UPDATE proposals SET status=?, decided_ts=?, decided_by=?, decision_reason=?, proposed_entry=? WHERE id=? AND status='pending'",
                (status, now, actor, reason.strip(), entry, proposal_id),
            )
            sym = row["ticker"]
            if action == "defer":
                self.db.enqueue_scheduled_task(agent="portfolio_manager", chat=sym,
                    when_ts=scheduled.isoformat().replace("+00:00", "Z"), source="agent",
                    reason=reason.strip(), data={"ticker": sym})
            if action == "ask":
                chat = self.db.get_or_create_chat(row["agent"], sym)
                self.db.append_message(chat_id=chat, author=actor, text=reason.strip(),
                                       kind="original", cycle_id=row["cycle_id"], ts=now)
            self.db.write_dossier_section(sym, "status", {
                "accepted": "approved", "deferred": "monitoring", "rejected": "declined", "asked": "analyzing"
            }[status], actor, now)
            previous = self.db.connection.execute(
                "SELECT document_json FROM dossier_versions WHERE ticker=? ORDER BY version DESC LIMIT 1", (sym,)
            ).fetchone()
            prior_proposal = json.loads(previous["document_json"]).get("proposal", {}) if previous else {}
            self.db.write_dossier_section(sym, "proposal", {**prior_proposal, "id": proposal_id,
                "status": status, "submitted_ts": row["submitted_ts"]}, actor, now)
            self.db.write_dossier_section(sym, "decisions", {
                "ts": now, "actor": actor, "action": action, "reason": reason.strip(),
                "cycle_id": row["cycle_id"],
            }, actor, now)
            if self.db.event_log:
                self.db.event_log.append("proposal.decided", f"proposal:{proposal_id}",
                    {"id": proposal_id, "ticker": sym, "action": action, "status": status}, actor)
        return {"id": proposal_id, "status": status}

    def _increment_cycle_budget(self, cycle_id: int | None, category: str) -> None:
        """Increment message or subagent call counters in cycle budget_used_json."""
        if cycle_id is None:
            return
        row = self.db.get_cycle(cycle_id)
        if not row:
            return
        budget_used = {}
        if row.get("budget_used_json"):
            try:
                budget_used = json.loads(row["budget_used_json"])
            except (ValueError, TypeError) as err:
                logger.warning("Cycle budget usage unreadable: %s", err)
                budget_used = {}
        budget_used[category] = budget_used.get(category, 0) + 1
        budget_used["total"] = budget_used.get("total", 0) + 1
        self.db.connection.execute(
            "UPDATE cycles SET budget_used_json = ? WHERE id = ?",
            (json.dumps(budget_used), cycle_id),
        )

    def entry_of_deferred_buy(self, proposal_id: int) -> float | None:
        """Entry price the order would have now; None for a sell or when no draft is possible. A price alert watches it."""
        row = self.db.connection.execute("SELECT ticker, direction FROM proposals WHERE id = ?", (proposal_id,)).fetchone()
        if row is None or row["direction"] != "buy":
            return None
        state = self._get_or_create_ticker_state(row["ticker"])
        state.pop("draft", None)  # an old draft has an old price
        self._recompute_draft_if_possible(row["ticker"], state)
        draft = state.get("draft") or {}
        return draft.get("entry") if draft.get("side") == "buy" else None

    def current_draft(self, ticker: str, action: str | None = None) -> dict[str, Any]:
        """The order draft of now. `action` asks for a buy or a sell when no proposal gives a direction."""
        state = self._get_or_create_ticker_state(ticker)
        if action:
            state.pop("draft", None)  # an old draft may be of the other side
        self._recompute_draft_if_possible(ticker, state, action)
        return {"ticker": ticker, "draft": state.get("draft")}

    def _recompute_draft_if_possible(self, ticker: str, state: dict[str, Any], action: str | None = None) -> None:
        """Deterministically recompute the order draft if minimal inputs exist."""
        ticker = ticker.upper().strip()
        # 1. Determine direction & conviction
        decision = state.get("decision")
        if not action and isinstance(decision, dict) and decision.get("action") in ("buy", "sell"):
            action = decision["action"]
        direction, conviction = self._proposed_side(ticker, state)
        if action and action != direction:
            direction, conviction = action, Decimal("0.5")
        if not direction:
            return

        # 2. Price
        try:
            quote_data = self.market_data.quote(ticker)
            price_val = (
                quote_data.get("price")
                or quote_data.get("c")
                or quote_data.get("close")
            )
            if price_val is None:
                return
            current_price = Decimal(str(price_val))
            if current_price <= Decimal("0"):
                return
        except Exception as err:
            logger.warning("Draft not computable, price unreadable: %s", err)
            return

        # 3. ATR
        atr = None
        try:
            bars = self.market_data.ohlcv(ticker, interval="1d", limit=30)
            if len(bars) >= 15:
                highs = [Decimal(str(b["h"])) for b in bars]
                lows = [Decimal(str(b["l"])) for b in bars]
                closes = [Decimal(str(b["c"])) for b in bars]
                atr_vals = average_true_range(highs, lows, closes, window=14)
                if atr_vals:
                    atr = atr_vals[-1]
        except Exception as err:
            logger.warning("ATR not computable from bars: %s", err)

        if atr is None:
            if "atr" in quote_data:
                try:
                    atr = Decimal(str(quote_data["atr"]))
                except (ArithmeticError, ValueError, TypeError) as err:
                    logger.warning("Quote ATR unreadable: %s", err)
            elif "atr" in state.get("coefficients", {}):
                try:
                    atr = Decimal(str(state["coefficients"]["atr"]))
                except (ArithmeticError, ValueError, TypeError) as err:
                    logger.warning("State ATR unreadable: %s", err)

        if atr is None or atr <= Decimal("0"):
            return

        # 4. Equity
        try:
            account = self.broker_reader.get_account()
            eq_val = getattr(account, "equity", None)
            if eq_val is None and isinstance(account, dict):
                eq_val = account.get("equity")
            if eq_val is None:
                return
            equity = Decimal(str(eq_val))
            if equity <= Decimal("0"):
                return
        except Exception as err:
            logger.warning("Draft not computable, equity unreadable: %s", err)
            return

        # 5. Position quantity for sell
        position_quantity = None
        if direction == "sell":
            try:
                positions = self.broker_reader.get_positions()
                matching = None
                for p in positions:
                    sym = getattr(p, "symbol", "") if hasattr(p, "symbol") else p.get("symbol", "")
                    if sym.upper() == ticker:
                        matching = p
                        break
                if matching is None:
                    return
                qty = (
                    getattr(matching, "quantity", None)
                    if hasattr(matching, "quantity")
                    else matching.get("quantity")
                )
                if qty is None:
                    return
                position_quantity = Decimal(str(qty))
                if position_quantity <= Decimal("0"):
                    return
            except Exception as err:
                logger.warning("Sell draft not computable, position unreadable: %s", err)
                return

        # 6. Coefficients
        coeffs = state.get("coefficients", {})
        if "k_entry" in coeffs and coeffs["k_entry"] is not None:
            k_entry = Decimal(str(coeffs["k_entry"]))
        else:
            k_entry = default_k_entry(conviction)

        risk_fraction = (
            Decimal(str(coeffs["risk_fraction"]))
            if coeffs.get("risk_fraction") is not None
            else Decimal("0.01")
        )
        k_stop = (
            Decimal(str(coeffs["k_stop"]))
            if coeffs.get("k_stop") is not None
            else DEFAULT_K_STOP
        )
        k_tp = (
            Decimal(str(coeffs["k_tp"]))
            if coeffs.get("k_tp") is not None
            else DEFAULT_K_TP
        )

        max_notional = self._max_buy_notional(ticker, equity) if direction == "buy" else None

        try:
            inputs = OrderDraftInputs(
                symbol=ticker,
                side=direction,
                current_price=current_price,
                atr=atr,
                equity=equity,
                risk_fraction=risk_fraction,
                k_entry=k_entry,
                k_stop=k_stop,
                k_tp=k_tp,
                position_quantity=position_quantity,
                max_notional=max_notional,
            )
            draft = build_order_draft(inputs)
            state["draft"] = {
                "symbol": draft.symbol,
                "side": draft.side,
                "entry": float(draft.entry),
                "stop": float(draft.stop) if draft.stop is not None else None,
                "take_profit": float(draft.take_profit) if draft.take_profit is not None else None,
                "quantity": float(draft.quantity),
                "risk_reward": float(draft.risk_reward) if draft.risk_reward is not None else None,
                "risk_amount": float(draft.risk_amount) if draft.risk_amount is not None else None,
                "notional": float(draft.notional),
                "atr": float(draft.atr) if draft.atr is not None else None,
                "draft_hash": draft.draft_hash,
            }
        except (DraftNotViable, ValueError):
            pass

    def _proposed_side(self, ticker: str, state: dict[str, Any]) -> tuple[str | None, Decimal]:
        """Side and conviction of the latest proposal, else of the first analyst who says buy or sell."""
        candidates = list(state.get("suggestions", {}).values())
        proposal = self.db.connection.execute(
            "SELECT direction, conviction FROM proposals WHERE ticker = ? ORDER BY id DESC LIMIT 1", (ticker,)
        ).fetchone()
        if proposal:
            candidates.insert(0, dict(proposal))
        for candidate in candidates:
            if not isinstance(candidate, dict) or candidate.get("direction") not in ("buy", "sell"):
                continue
            try:
                return candidate["direction"], Decimal(str(candidate.get("conviction", "0.5")))
            except (ArithmeticError, ValueError, TypeError) as err:
                logger.warning("Conviction unreadable: %s", err)
                return candidate["direction"], Decimal("0.5")
        return None, Decimal("0.5")

    def _max_buy_notional(self, ticker: str, equity: Decimal) -> Decimal | None:
        """Room left under the Risk Gate's max position for ticker.

        None when no limit is configured; zero when the limit or the positions cannot be read.
        """
        if self.max_position_fraction is None:
            return None
        try:
            fraction = self.max_position_fraction()
        except Exception:
            # Fail closed: an unreadable limit must not read as "no cap".
            logger.exception("Max position limit unreadable; no buy room for %s", ticker)
            return Decimal("0")
        if fraction is None:
            return None
        held = Decimal("0")
        try:
            for p in self.broker_reader.get_positions():
                sym = getattr(p, "symbol", None) or (p.get("symbol", "") if isinstance(p, dict) else "")
                if str(sym).upper() != ticker:
                    continue
                mv = getattr(p, "market_value", None) if not isinstance(p, dict) else p.get("market_value")
                if mv is None:
                    qty = getattr(p, "quantity", None) if not isinstance(p, dict) else p.get("quantity")
                    price = getattr(p, "current_price", None) if not isinstance(p, dict) else p.get("current_price")
                    mv = Decimal(str(qty or 0)) * Decimal(str(price or 0))
                held += abs(Decimal(str(mv)))
        except Exception:
            # Fail closed: without the current holding the remaining room is unknown.
            logger.exception("Positions unreadable; no buy room for %s", ticker)
            return Decimal("0")
        return max(Decimal("0"), equity * Decimal(str(fraction)) - held)

    def _has_future_scheduled_task(self, ticker: str) -> bool:
        """Check whether a pending scheduled task exists for ticker in the future."""
        now_ts = self._now_iso()
        sym = ticker.upper().strip()
        row = self.db.connection.execute(
            """
            SELECT id FROM scheduled_tasks
            WHERE (UPPER(chat) = ? OR UPPER(data_json) LIKE ?)
              AND status = 'pending'
              AND when_ts > ?
            LIMIT 1
            """,
            (sym, f"%{sym}%", now_ts),
        ).fetchone()
        return row is not None
