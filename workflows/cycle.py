"""Cycle runner driving a single ticker analysis cycle."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from agents.backend import (
    AgentBackend,
    AgentSpec,
    ChatMessage,
    StepResult,
)
from config.office_settings import OfficeSettings
from execution.order_draft import OrderDraft
from execution.order_flow import OrderFlow, Outcome
from execution.risk_gate import RiskGateContext
from execution.risk_limits import active_gate_enabled, active_gate_limits
from storage.office_db import OfficeDB
from storage.registry import LlmCallRecord, RegistryWriter
from tools.environment import AgentEnvironment
from workflows.scheduling import (
    TaskSource,
    _add_trading_days,
    clamp_schedule_date,
    ensure_next_check_task,
)

logger = logging.getLogger(__name__)

_MAX_TOOL_TURNS = 12
_MAX_COORDINATOR_NUDGES = 2


class DailyBudgetExceeded(RuntimeError):
    """The agent spent its daily LLM budget: no call is made until tomorrow."""

# Market is part of the desk (canvas: Analyst Research = Market + Sentiment): it answers when
# the ticker agent or the PM writes to it in a ticker cycle.
_ANALYST_AGENTS = (
    "market_analyst",
    "sentiment_analyst",
    "technical_analyst",
    "fundamental_analyst",
    "risk_analyst",
)


def _cents(value: Any) -> Decimal:
    """Stored drafts may predate cent rounding: brokers reject sub-penny prices."""
    return Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


class CycleRunner:
    """Orchestrates an analysis cycle on a single ticker from opening to PM decision."""

    def __init__(
        self,
        db: OfficeDB,
        backend: AgentBackend,
        env: AgentEnvironment,
        order_flow: OrderFlow,
        clock: Callable[[], datetime] | datetime | None,
        settings: OfficeSettings,
        registry: RegistryWriter | None,
        ticker: str,
        cycle_id: int,
        sleep_fn: Callable[[float], None] = time.sleep,
        event_log: Any = None,
    ) -> None:
        self.db = db
        self.backend = backend
        self.env = env
        self.order_flow = order_flow
        self.clock = clock
        self.settings = settings
        self.registry = registry
        self.ticker = ticker.upper().strip()
        self.cycle_id = cycle_id
        self.sleep_fn = sleep_fn
        self.event_log = event_log

        self._last_seen_message_id: dict[int, int] = {}
        self._init_last_seen()

    def _close_cycle(self, outcome: str) -> None:
        now = self.get_now_iso()
        self.db.close_cycle(self.cycle_id, outcome=outcome, closed_ts=now)
        # A closed cycle leaves no proposal waiting for the PM: the ones still
        # pending follow the cycle outcome (accept_order does not touch them).
        self.db.connection.execute(
            "UPDATE proposals SET status = ?, decided_ts = COALESCE(decided_ts, ?), "
            "decided_by = COALESCE(decided_by, 'portfolio_manager') "
            "WHERE cycle_id = ? AND status = 'pending'",
            ("accepted" if outcome == "accepted" else "deferred", now, self.cycle_id),
        )
        if outcome == "auto_deferred":
            self.db.write_dossier_section(self.ticker, "status", "monitoring", "system", self.get_now_iso())
        if self.event_log is not None:
            self.event_log.append(
                type="cycle.closed",
                subject=f"cycle:{self.cycle_id}",
                payload={"cycle_id": self.cycle_id, "ticker": self.ticker, "outcome": outcome},
                actor="cycle",
            )

    def get_now(self) -> datetime:
        if self.clock is not None:
            t = self.clock() if callable(self.clock) else self.clock
        else:
            t = datetime.now(UTC)
        if t.tzinfo is None:
            t = t.replace(tzinfo=UTC)
        return t

    def get_now_iso(self) -> str:
        return self.get_now().isoformat().replace("+00:00", "Z")

    def _init_last_seen(self) -> None:
        """Initialize seen message pointers so analysts only read new messages."""
        pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
        # For PM, we want the opening message to be unread, so last_seen is set
        # to the maximum message ID *before* the current cycle's messages.
        prev_pm_msgs = self.db.connection.execute(
            """
            SELECT COALESCE(MAX(id), 0) as max_id FROM messages
            WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)
            """,
            (pm_chat_id, self.cycle_id),
        ).fetchone()
        self._last_seen_message_id[pm_chat_id] = int(prev_pm_msgs["max_id"]) if prev_pm_msgs else 0

        ticker_agent = f"ticker:{self.ticker}"
        ticker_chat = self.db.get_or_create_chat(ticker_agent, self.ticker)
        has_ticker_agent = True
        if hasattr(self.backend, "script"):
            script = self.backend.script
            if isinstance(script, Mapping):
                has_ticker_agent = any(
                    (k[0] in (ticker_agent, "ticker_agent") if isinstance(k, tuple) else k in (ticker_agent, "ticker_agent"))
                    for k in script
                )
            elif callable(script):
                code = getattr(script, "__code__", None)
                consts = [str(c) for c in (code.co_consts if code else ())]
                has_ticker_agent = any("ticker:" in c or "ticker_agent" in c for c in consts)
            else:
                has_ticker_agent = False

        self.has_ticker_agent = has_ticker_agent
        self._nudges = 0
        if self.has_ticker_agent:
            pm_row = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ?", (pm_chat_id,)).fetchone()
            self._last_seen_message_id[pm_chat_id] = int(pm_row["m"]) if pm_row else 0
            prev = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)", (ticker_chat, self.cycle_id)).fetchone()
            self._last_seen_message_id[ticker_chat] = int(prev["m"]) if prev else 0
        else:
            prev_pm_msgs = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ? AND (cycle_id IS NULL OR cycle_id != ?)",
                (pm_chat_id, self.cycle_id),
            ).fetchone()
            self._last_seen_message_id[pm_chat_id] = int(prev_pm_msgs["max_id"]) if prev_pm_msgs else 0
            cur_ticker = self.db.connection.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ?", (ticker_chat,)).fetchone()
            self._last_seen_message_id[ticker_chat] = int(cur_ticker["m"]) if cur_ticker else 0

        # For analysts, set to current max message ID so only new messages in this cycle
        # trigger them
        for agent in _ANALYST_AGENTS:
            chat_id = self.db.get_or_create_chat(agent, self.ticker)
            row = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ?",
                (chat_id,),
            ).fetchone()
            self._last_seen_message_id[chat_id] = int(row["max_id"]) if row else 0

    def _get_agent_spec(self, agent_name: str) -> AgentSpec:
        try:
            cfg = self.settings.get_agent(agent_name)
            model = cfg.model
            endpoint = cfg.endpoint
            effort = cfg.effort
            prompt = ""
            if cfg.system_prompt_path:
                try:
                    with open(cfg.system_prompt_path, encoding="utf-8") as f:
                        prompt = f.read()
                except OSError:
                    pass
            prompt_hash = ""
            if not prompt:
                try:
                    from prompts.loader import load_prompt

                    prompt, prompt_hash = load_prompt(agent_name, db=self.db)
                except (FileNotFoundError, KeyError, ValueError):
                    pass
        except KeyError:
            prompt_hash = ""
            model = "my-combo"
            endpoint = "http://localhost:20128/v1"
            effort = "medium"
            prompt = ""

        role = agent_name
        reg = self.db.get_agent(agent_name)
        if reg and reg.get("role"):
            role = reg["role"]

        return AgentSpec(
            name=agent_name,
            role=role,
            model=model,
            endpoint=endpoint,
            effort=effort,
            system_prompt=prompt,
            prompt_hash=prompt_hash,
        )

    def _build_chat_context(self, agent_name: str, chat_id: int) -> list[ChatMessage]:
        rows = self.db.list_messages(chat_id)
        context: list[ChatMessage] = [
            ChatMessage(role="system", content=self._situation_header(), name="system")
        ]
        for r in rows:
            author = r["author"]
            text = r["text"]
            if author == agent_name:
                role = "assistant"
            elif author == "system":
                role = "system"
            else:
                role = "user"
            context.append(ChatMessage(role=role, content=text, name=author))
        return context

    def _check_daily_budget(self, agent_name: str) -> None:
        """Stop an agent that already spent its daily budget (settings: agents.<id>.daily_budget)."""
        try:
            limit = self.settings.get_agent(agent_name).daily_budget
        except KeyError:
            return
        if not limit:
            return
        day = self.get_now().strftime("%Y-%m-%d")
        pattern = "ticker:%" if agent_name.startswith("ticker:") else agent_name
        row = self.db.connection.execute(
            "SELECT COALESCE(SUM(cost), 0) FROM llm_calls WHERE agent LIKE ? AND ts LIKE ?",
            (pattern, f"{day}%"),
        ).fetchone()
        spent = float(row[0] or 0)
        if spent >= float(limit):
            raise DailyBudgetExceeded(
                f"Budget giornaliero di {agent_name} esaurito: {spent:.2f} su {float(limit):.2f} USD"
            )

    def _mark_not_executed(self, reasons: str) -> None:
        """An accepted decision whose order never left must not look 'accepted' next time."""
        now = self.get_now_iso()
        self.db.connection.execute(
            "UPDATE proposals SET status = 'deferred' WHERE cycle_id = ? AND status IN ('pending', 'accepted')",
            (self.cycle_id,),
        )
        self.db.write_dossier_section(self.ticker, "status", "monitoring", "risk_gate", now)
        self.db.write_dossier_section(self.ticker, "risk", {
            "verdict": "declined", "rationale": reasons, "guardrails": [],
        }, "risk_gate", now)

    def _situation_header(self) -> str:
        """Where and when the agent is: the models otherwise assume their training date."""
        now = self.get_now()
        return (
            f"Data e ora correnti: {now.strftime('%Y-%m-%d %H:%M')} UTC ({now.strftime('%A')}). "
            f"Ciclo #{self.cycle_id} sul ticker {self.ticker}. "
            "Lavori in autonomia: nessun umano risponde in questa chat, quindi non fare domande "
            "e agisci con i tool."
        )

    def _coordinator(self) -> str:
        return f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"

    def _nudge_coordinator(self) -> bool:
        """Wake the coordinator that stopped talking without a proposal or a decision.

        Models sometimes end a turn with prose ("shall I proceed?") as if a human were there.
        Instead of closing the cycle as Rimando at once, remind it twice that it must act.
        """
        if self._nudges >= _MAX_COORDINATOR_NUDGES:
            return False
        self._nudges += 1
        coordinator = self._coordinator()
        chat_id = self.db.get_or_create_chat(coordinator, self.ticker)
        if coordinator.startswith("ticker:"):
            todo = (
                f"in questo ciclo #{self.cycle_id} non hai ancora inviato nessuna proposta (tesi e "
                "proposte dei cicli precedenti non contano): "
                "interroga gli specialisti con send_message oppure, se hai già i contributi, "
                "registra la tesi con write_thesis e invia la proposta con submit_proposal"
            )
        else:
            todo = "interroga gli Analyst con send_message oppure decidi con accept_order o defer"
        self.db.append_message(
            chat_id=chat_id,
            author="system",
            text=f"Nessuno risponderà a domande: prosegui ora, {todo}.",
            kind="original",
            cycle_id=self.cycle_id,
            ts=self.get_now_iso(),
        )
        return True

    def _pending_analyst_replies(self, outgoing: Sequence[Any] = ()) -> list[str]:
        """Analysts the PM has written to in this cycle that have not yet taken their turn."""
        pending: list[str] = []
        for agent in _ANALYST_AGENTS:
            chat_id = self.db.get_or_create_chat(agent, self.ticker)
            row = self.db.connection.execute(
                "SELECT COALESCE(MAX(id), 0) AS m FROM messages "
                "WHERE chat_id = ? AND cycle_id = ? AND author = 'portfolio_manager'",
                (chat_id, self.cycle_id),
            ).fetchone()
            unread = int(row["m"]) > self._last_seen_message_id.get(chat_id, 0)
            queued = any(getattr(o, "to_agent", None) == agent for o in outgoing)
            if unread or queued:
                pending.append(agent)
        return pending

    def _clear_previous_decision(self) -> None:
        """A decision belongs to its cycle: a new cycle must not inherit the previous one."""
        row = self.db.get_ticker_state(self.ticker)
        if not row or not row.get("state_json"):
            return
        try:
            state = json.loads(row["state_json"])
        except Exception:
            return
        if isinstance(state, dict) and state.pop("decision", None) is not None:
            self.db.set_ticker_state(self.ticker, state, updated_ts=self.get_now_iso())

    def _pm_has_decided(self) -> bool:
        row = self.db.get_ticker_state(self.ticker)
        if not row or not row.get("state_json"):
            return False
        try:
            decision = json.loads(row["state_json"]).get("decision")
        except Exception:
            return False
        return isinstance(decision, dict) and decision.get("status") in ("accepted", "deferred")

    def _get_budget_used(self) -> dict[str, int]:
        row = self.db.get_cycle(self.cycle_id)
        if not row or not row.get("budget_used_json"):
            return {"messages": 0, "subagents": 0, "total": 0}
        try:
            return json.loads(row["budget_used_json"])
        except Exception:
            return {"messages": 0, "subagents": 0, "total": 0}

    def _increment_budget(self, category: str) -> None:
        budget = self._get_budget_used()
        budget[category] = budget.get(category, 0) + 1
        budget["total"] = budget.get("total", 0) + 1
        self.db.connection.execute(
            "UPDATE cycles SET budget_used_json = ? WHERE id = ?",
            (json.dumps(budget), self.cycle_id),
        )

    def _ensure_future_scheduled_task(self) -> None:
        now_ts = self.get_now_iso()
        sym = self.ticker.upper().strip()
        # Prefer the investment state's next_check_date (Dynamic Temporal Checkpoint).
        next_check_iso = None
        try:
            state = self.db.get_ticker_state(sym)
            if state and state.get("state_json"):
                doc = json.loads(state["state_json"])
                thesis = doc.get("thesis") if isinstance(doc, dict) else None
                if isinstance(thesis, dict):
                    next_check_iso = thesis.get("next_check_date")
        except Exception:
            next_check_iso = None

        if next_check_iso:
            # Clamp to the configured min/max trading days and use the Office dedupe seam.
            try:
                requested = datetime.fromisoformat(str(next_check_iso).replace("Z", "+00:00"))
                if requested.tzinfo is None:
                    requested = requested.replace(tzinfo=UTC)
            except Exception:
                requested = self.get_now()
            clamped = clamp_schedule_date(
                requested=requested,
                now=self.get_now(),
                min_trading_days=self.min_trading_days,
                max_trading_days=self.max_trading_days,
                calendar=self.env.calendar,
            )
            created = ensure_next_check_task(
                self.db, self.event_log, sym, clamped, note=f"Next scheduled check on {sym}"
            )
            if created is not None:
                return

        # Fall back: no pending future task for this ticker → schedule next trading day.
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
        if not row:
            next_date = _add_trading_days(self.get_now().date(), 1, self.env.calendar)
            next_dt = datetime.combine(next_date, datetime.min.time(), tzinfo=UTC)
            next_iso = next_dt.isoformat().replace("+00:00", "Z")
            self.db.enqueue_scheduled_task(
                agent="portfolio_manager",
                chat=sym,
                when_ts=next_iso,
                source=TaskSource.AGENT.value,
                reason=f"Controllo programmato successivo su {sym}",
                data={"ticker": sym},
            )

    def _process_order_flow(self, action: str, state: dict[str, Any]) -> Outcome:
        draft_dict = state.get("draft")
        if not draft_dict:
            # The draft is deterministic and computed on demand (read_draft): an accept that
            # arrives before it was persisted must use the same computation, not give up.
            try:
                draft_dict = (self.env.current_draft(self.ticker) or {}).get("draft")
            except Exception:
                logger.exception("Bozza non calcolabile per %s", self.ticker)
                draft_dict = None
        if not draft_dict or draft_dict.get("side") != action:
            return Outcome(
                status="deferred",
                reasons=("Nessuna bozza dell'ordine valida presente nello stato",),
                action=action,
            )

        draft = OrderDraft(
            symbol=draft_dict["symbol"],
            side=draft_dict["side"],
            entry=_cents(draft_dict["entry"]),
            stop=_cents(draft_dict["stop"]) if draft_dict.get("stop") is not None else None,
            take_profit=(
                _cents(draft_dict["take_profit"])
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
            today=self.get_now().date(),
        )

        return self.order_flow.process_accepted_order(
            ticker=self.ticker,
            action=action,
            draft=draft,
            ctx=gate_ctx,
        )

    def _step_agent(
        self,
        agent_name: str,
        chat_id: int,
        extra_context: list[ChatMessage] | None = None,
    ) -> StepResult | None:
        """Execute a step for agent with 2 retries on transient errors."""
        attempt = 0
        wait = 0.5
        while True:
            attempt += 1
            try:
                self._check_daily_budget(agent_name)
                chat_context = self._build_chat_context(agent_name, chat_id) + (extra_context or [])
                tools = self.env.tools_for(agent_name, chat_id=chat_id, cycle_id=self.cycle_id)
                agent_spec = self._get_agent_spec(agent_name)

                self.db.set_agent_status(agent_name, "working", {
                    "cycle_id": self.cycle_id, "ticker": self.ticker, "chat_id": chat_id,
                })
                try:
                    result = self.backend.step(agent_spec, chat_context, tools)
                finally:
                    self.db.set_agent_status(agent_name, "idle")

                if self.registry:
                    usage = result.usage
                    tokens_in = usage.prompt_tokens if usage else 0
                    tokens_out = usage.completion_tokens if usage else 0
                    cost = usage.cost if usage and usage.cost is not None else 0.0
                    self.registry.enqueue(
                        LlmCallRecord(
                            agent=agent_name,
                            model=agent_spec.model,
                            tokens_in=tokens_in,
                            tokens_out=tokens_out,
                            cost=cost,
                            chat_id=chat_id,
                            prompt_hash=agent_spec.prompt_hash,
                            ts=self.get_now_iso(),
                        )
                    )
                return result
            except DailyBudgetExceeded as exc:
                # No retry: a coordinator without budget ends the cycle as Rimando, a specialist
                # is skipped and the cycle goes on without it.
                self.db.add_inbox("warning", str(exc), ts=self.get_now_iso())
                return None
            except Exception as exc:
                if attempt <= 2:
                    self.sleep_fn(wait)
                    wait *= 2.0
                    continue
                # All 2 retries exhausted
                if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
                    # Coordinator failure -> deterministic Rimando + inbox
                    self.db.add_inbox(
                        "error",
                        f"Fallimento {'PM' if agent_name in ('pm', 'portfolio_manager') else agent_name} su {self.ticker}: {exc}",
                        ts=self.get_now_iso(),
                    )
                    pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
                    self.db.append_message(
                        chat_id=pm_chat_id,
                        author="system",
                        text=f"Rimando: fallimento persistente di {agent_name} ({exc}).",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    return None
                else:
                    # Specialist failure -> write error in chat and notify PM so cycle continues
                    err_msg_id = self.db.append_message(
                        chat_id=chat_id,
                        author=agent_name,
                        text=f"Errore durante l'elaborazione dell'agente {agent_name}: {exc}",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    self._last_seen_message_id[chat_id] = max(
                        self._last_seen_message_id.get(chat_id, 0), err_msg_id
                    )

                    # Notify the coordinating agent so it can continue with the error in context.
                    dest_coord = f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"
                    pm_chat_id = self.db.get_or_create_chat(dest_coord, self.ticker)
                    self.db.append_message(
                        chat_id=pm_chat_id,
                        author=agent_name,
                        text=f"Segnalazione errore da {agent_name}: {exc}",
                        kind="original",
                        cycle_id=self.cycle_id,
                        ts=self.get_now_iso(),
                    )
                    return None

    def run(self) -> str:
        """Run the cycle loop until PM decides or cycle budget is exhausted.

        Any exception inside the cycle body still closes the cycle row (as
        ``interrupted``) and returns agent statuses to idle, so cycles never
        stay open forever and slots are always freed.
        """
        try:
                pm_chat_id = self.db.get_or_create_chat("portfolio_manager", self.ticker)
                self._clear_previous_decision()

                while True:
                    # 1. Check budget exhaustion
                    budget = self._get_budget_used()
                    if budget.get("total", 0) >= self.settings.budgets.cycle_budget:
                        self.db.add_inbox(
                            "warning",
                            f"Budget ciclo esaurito per {self.ticker} (utilizzati: {budget.get('total')})",
                            ts=self.get_now_iso(),
                        )
                        self.db.append_message(
                            chat_id=pm_chat_id,
                            author="system",
                            text=(
                                f"Rimando deterministico: budget del ciclo "
                                f"({self.settings.budgets.cycle_budget}) esaurito."
                            ),
                            kind="original",
                            cycle_id=self.cycle_id,
                            ts=self.get_now_iso(),
                        )
                        self._ensure_future_scheduled_task()
                        self._close_cycle("auto_deferred")
                        return "auto_deferred"

                    proposal_row = self.db.connection.execute(
                        "SELECT * FROM proposals WHERE ticker = ? AND cycle_id = ? "
                        "AND status IN ('accepted', 'deferred', 'rejected') ORDER BY id DESC LIMIT 1",
                        (self.ticker, self.cycle_id),
                    ).fetchone()
                    if proposal_row:
                        p_status = proposal_row["status"]
                        if p_status == "accepted":
                            with self.db.transaction():
                                claim = self.db.connection.execute(
                                    "UPDATE proposals SET status='processing' WHERE id=? AND status='accepted'",
                                    (proposal_row["id"],),
                                )
                                if claim.rowcount != 1:
                                    self._ensure_future_scheduled_task()
                                    self._close_cycle("auto_deferred")
                                    return "auto_deferred"
                        if p_status == "deferred":
                            self._ensure_future_scheduled_task()
                            self._close_cycle("deferred")
                            return "deferred"
                        if p_status == "rejected":
                            self._ensure_future_scheduled_task()
                            self._close_cycle("auto_deferred")
                            return "auto_deferred"
                        if p_status == "accepted":
                            try:
                                draft = self.env.current_draft(self.ticker).get("draft")
                                outcome = self._process_order_flow(proposal_row["direction"], {"draft": draft})
                            except Exception as exc:
                                logger.exception("Proposal order flow failed for %s", self.ticker)
                                outcome = Outcome(status="deferred", reasons=(str(exc),), action=proposal_row["direction"])
                            self._ensure_future_scheduled_task()
                            if outcome.is_submitted or outcome.is_queued or outcome.is_pending:
                                self.db.connection.execute("UPDATE proposals SET status='accepted' WHERE id=? AND status='processing'", (proposal_row["id"],))
                                self.db.write_dossier_section(self.ticker, "risk", {
                                    "verdict": "approved", "rationale": "Risk Gate superato", "guardrails": [],
                                }, "risk_gate", self.get_now_iso())
                                self._close_cycle("accepted")
                                return "accepted"
                            reasons = "; ".join(outcome.reasons) or outcome.status
                            self.db.connection.execute("UPDATE proposals SET status='deferred' WHERE id=? AND status='processing'", (proposal_row["id"],))
                            self.db.add_inbox("warning", f"Risk Gate {self.ticker}: {reasons}", ts=self.get_now_iso())
                            self.db.append_message(chat_id=pm_chat_id, author="system",
                                text=f"Rimando: ordine non eseguito. Motivo: {reasons}",
                                cycle_id=self.cycle_id, ts=self.get_now_iso())
                            self.db.write_dossier_section(self.ticker, "status", "monitoring", "risk_gate", self.get_now_iso())
                            self.db.write_dossier_section(self.ticker, "risk", {
                                "verdict": "declined", "rationale": reasons, "guardrails": [],
                            }, "risk_gate", self.get_now_iso())
                            self._close_cycle("auto_deferred")
                            return "auto_deferred"

                    # 2. Check PM decision in ticker_state
                    st_row = self.db.get_ticker_state(self.ticker)
                    if st_row and st_row.get("state_json"):
                        try:
                            state_data = json.loads(st_row["state_json"])
                        except Exception:
                            state_data = {}
                        decision = state_data.get("decision")
                        if decision and isinstance(decision, dict):
                            status = decision.get("status")
                            action = decision.get("action")
                            if status in ("accepted", "deferred"):
                                if action == "defer":
                                    self._ensure_future_scheduled_task()
                                    self._close_cycle("deferred")
                                    return "deferred"
                                elif action in ("buy", "sell"):
                                    outcome = self._process_order_flow(action, state_data)
                                    self._ensure_future_scheduled_task()
                                    if outcome.is_submitted or outcome.is_queued or outcome.is_pending:
                                        self._close_cycle("accepted")
                                        return "accepted"
                                    else:
                                        reasons_str = (
                                            "; ".join(outcome.reasons)
                                            if outcome.reasons
                                            else outcome.status
                                        )
                                        self.db.append_message(
                                            chat_id=pm_chat_id,
                                            author="system",
                                            text=(
                                                f"Rimando: ordine non eseguito ({outcome.status}). "
                                                f"Motivo: {reasons_str}"
                                            ),
                                            kind="original",
                                            cycle_id=self.cycle_id,
                                            ts=self.get_now_iso(),
                                        )
                                        self._mark_not_executed(reasons_str)
                                        self._close_cycle("auto_deferred")
                                        return "auto_deferred"

                    # 3. Find agents with unread messages from other authors
                    agents_to_step: list[tuple[str, int]] = []

                    # Check analysts first
                    for analyst in _ANALYST_AGENTS:
                        c_id = self.db.get_or_create_chat(analyst, self.ticker)
                        last_seen = self._last_seen_message_id.get(c_id, 0)
                        row = self.db.connection.execute(
                            """
                            SELECT COALESCE(MAX(id), 0) as max_id FROM messages
                            WHERE chat_id = ? AND id > ? AND author != ?
                            """,
                            (c_id, last_seen, analyst),
                        ).fetchone()
                        if row and row["max_id"] > last_seen:
                            agents_to_step.append((analyst, c_id))

                    if self.has_ticker_agent:
                        ticker_agent = f"ticker:{self.ticker}"
                        ticker_chat = self.db.get_or_create_chat(ticker_agent, self.ticker)
                        ticker_last_seen = self._last_seen_message_id.get(ticker_chat, 0)
                        ticker_row = self.db.connection.execute(
                            "SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE chat_id = ? AND id > ? AND author != ?",
                            (ticker_chat, ticker_last_seen, ticker_agent),
                        ).fetchone()
                        if ticker_row and ticker_row["m"] > ticker_last_seen:
                            agents_to_step.append((ticker_agent, ticker_chat))

                    # Check PM
                    pm_last_seen = self._last_seen_message_id.get(pm_chat_id, 0)
                    pm_row = self.db.connection.execute(
                        """
                        SELECT COALESCE(MAX(id), 0) as max_id FROM messages
                        WHERE chat_id = ? AND id > ? AND author NOT IN ('portfolio_manager', 'pm')
                        """,
                        (pm_chat_id, pm_last_seen),
                    ).fetchone()
                    if pm_row and pm_row["max_id"] > pm_last_seen:
                        agents_to_step.append(("portfolio_manager", pm_chat_id))

                    # If no agent has unread messages and PM hasn't decided, finish
                    if not agents_to_step:
                        if self._nudge_coordinator():
                            continue
                        # Nobody has unread messages -> default Rimando to prevent hanging
                        self._ensure_future_scheduled_task()
                        self._close_cycle("auto_deferred")
                        return "auto_deferred"

                    # Step agents in turns
                    for agent_name, chat_id in agents_to_step:
                        # Update last seen before or after step
                        cur_max_row = self.db.connection.execute(
                            "SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ?",
                            (chat_id,),
                        ).fetchone()
                        cur_max = int(cur_max_row["max_id"]) if cur_max_row else 0
                        self._last_seen_message_id[chat_id] = cur_max

                        step_res = self._step_agent(agent_name, chat_id)
                        if step_res is None:
                            if agent_name in ("pm", "portfolio_manager") or agent_name.startswith("ticker:"):
                                self._ensure_future_scheduled_task()
                                self._close_cycle("auto_deferred")
                                return "auto_deferred"
                            continue

                        # Execute tool calls; while the agent is not done, feed the results back
                        # so it can act on what it read (bounded multi-turn tool loop).
                        executed_send_keys: set[tuple[str, str, str]] = set()
                        tools = self.env.tools_for(agent_name, chat_id=chat_id, cycle_id=self.cycle_id)
                        tool_map = {t.name: t for t in tools}
                        extra_context: list[ChatMessage] = []

                        for _turn in range(_MAX_TOOL_TURNS):
                            tool_results: list[ChatMessage] = []
                            for tc in step_res.tool_calls:
                                if tc.name not in tool_map:
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=f"Errore: tool sconosciuto '{tc.name}'",
                                        )
                                    )
                                    continue
                                if agent_name in ("pm", "portfolio_manager") and tc.name in (
                                    "accept_order",
                                    "defer",
                                ):
                                    waiting = self._pending_analyst_replies(step_res.outgoing_messages)
                                    if waiting:
                                        tool_results.append(
                                            ChatMessage(
                                                role="tool",
                                                tool_call_id=tc.id,
                                                name=tc.name,
                                                content=(
                                                    "Errore: decisione non registrata. "
                                                    "Hai appena scritto a "
                                                    f"{', '.join(waiting)}: attendi i loro "
                                                    "contributi e decidi al turno successivo."
                                                ),
                                            )
                                        )
                                        continue
                                try:
                                    result = tool_map[tc.name].execute(tc)
                                    if tc.name == "send_message" and isinstance(tc.args, dict):
                                        to_ag = str(tc.args.get("to_agent", ""))
                                        top = str(tc.args.get("ticker_or_theme", ""))
                                        txt = str(tc.args.get("text", ""))
                                        executed_send_keys.add((to_ag, top, txt))
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=json.dumps(result, default=str)[:20000],
                                        )
                                    )
                                except Exception as e:
                                    logger.warning(f"Error executing tool {tc.name}: {e}")
                                    tool_results.append(
                                        ChatMessage(
                                            role="tool",
                                            tool_call_id=tc.id,
                                            name=tc.name,
                                            content=f"Errore: {e}",
                                        )
                                    )

                            if step_res.done or not step_res.tool_calls:
                                break
                            # The PM decision may already be recorded: stop asking for more turns.
                            if agent_name in ("pm", "portfolio_manager") and self._pm_has_decided():
                                break
                            extra_context.append(
                                ChatMessage(
                                    role="assistant",
                                    content=step_res.content,
                                    tool_calls=list(step_res.tool_calls),
                                )
                            )
                            extra_context.extend(tool_results)
                            next_res = self._step_agent(agent_name, chat_id, extra_context)
                            if next_res is None:
                                break
                            step_res = next_res

                        # Deliver outgoing messages not already sent via tool_call
                        for out in step_res.outgoing_messages:
                            if (out.to_agent, out.chat, out.text) not in executed_send_keys:
                                dest_agent = out.to_agent
                                if agent_name in _ANALYST_AGENTS and dest_agent in ("pm", "portfolio_manager") and self.has_ticker_agent:
                                    dest_agent = f"ticker:{self.ticker}"
                                if dest_agent.startswith("ticker:") and dest_agent != f"ticker:{self.ticker}":
                                    logger.warning("Ignoring cross-ticker message to %s", dest_agent)
                                    continue
                                dest_chat_id = self.db.get_or_create_chat(dest_agent, out.chat)
                                self.db.append_message(
                                    chat_id=dest_chat_id,
                                    author=agent_name,
                                    text=out.text,
                                    kind="original",
                                    cycle_id=self.cycle_id,
                                    ts=self.get_now_iso(),
                                )
                                self._increment_budget("messages")

                        # If content text is returned with no tool calls and no outgoing messages, log it
                        if step_res.content and not step_res.tool_calls and not step_res.outgoing_messages:
                            self.db.append_message(
                                chat_id=chat_id,
                                author=agent_name,
                                text=step_res.content,
                                kind="original",
                                cycle_id=self.cycle_id,
                                ts=self.get_now_iso(),
                            )

                        # An analyst's closing reply must reach the PM even if the model did not address
                        # it explicitly: relay the final content to the PM chat of this ticker.
                        if agent_name in _ANALYST_AGENTS and step_res.content:
                            last_msg = self.db.connection.execute(
                                "SELECT author FROM messages WHERE chat_id = ? AND cycle_id = ? AND author != ? ORDER BY id DESC LIMIT 1",
                                (chat_id, self.cycle_id, agent_name),
                            ).fetchone()
                            caller = last_msg["author"] if last_msg else None
                            if caller in ("portfolio_manager", "pm"):
                                dest = "portfolio_manager"
                            elif caller and caller.startswith("ticker:"):
                                dest = caller
                            else:
                                dest = f"ticker:{self.ticker}" if self.has_ticker_agent else "portfolio_manager"
                            wrote_to_dest = any(k[0] == dest for k in executed_send_keys) or any(
                                o.to_agent == dest for o in step_res.outgoing_messages
                            )
                            if not wrote_to_dest:
                                dest_chat_id = self.db.get_or_create_chat(dest, self.ticker)
                                self.db.append_message(
                                    chat_id=dest_chat_id,
                                    author=agent_name,
                                    text=step_res.content,
                                    kind="original",
                                    cycle_id=self.cycle_id,
                                    ts=self.get_now_iso(),
                                )
                                self._increment_budget("messages")

        finally:
            # Cycle always closes: if the body exited without closing the row
            # (e.g. an unhandled exception), close it as interrupted and return
            # agents to idle so slots are freed.
            try:
                cycle = self.db.get_cycle(self.cycle_id)
                if cycle is not None and cycle["status"] == "open":
                    self._close_cycle("interrupted")
                # Return any agent still marked working on this cycle back to idle.
                stale = {*self.db.agents_working_on_cycle(self.cycle_id)}
                stale |= {"portfolio_manager", "ticker:" + self.ticker}
                for agent_name in sorted(stale):
                    try:
                        self.db.set_agent_status(agent_name, "idle")
                    except Exception:
                        logger.exception("Failed to idle agent %s after cycle %s", agent_name, self.cycle_id)
            except Exception:
                logger.exception("Failed to finalize cycle %s", self.cycle_id)

