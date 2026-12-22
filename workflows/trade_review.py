"""The review of a closed trade: the ticker agent judges the decision first, then sees the result."""

from __future__ import annotations

import json
import logging
from datetime import timedelta
from typing import Any, Literal

from pydantic import BaseModel, Field

from agents.backend import AgentSpec, ChatMessage, ToolSpec
from agents.harness import HarnessError, ModelReply, RunCancelled, execute_tool
from analysis.trade_results import trade_days, trade_pnl, trade_r_multiple
from prompts.loader import load_prompt
from scheduling.tasks import ScheduledTask
from workflows.agent_specs import build_agent_spec, llm_call_record
from workflows.cycle_budget import check_daily_budget

logger = logging.getLogger(__name__)

MAX_REPLIES = 3  # a model that calls the tool wrongly can read the error and try again
MAX_MESSAGE_CHARS = 1500
DOSSIER_SECTIONS = ("thesis", "desks", "risk", "notes", "lessons")


class DecisionInput(BaseModel):
    """Step 1: the judgement of the decision."""

    decision_quality: Literal["good", "mixed", "poor", "not_assessable"]
    reasoning: str = Field(min_length=1, max_length=2000, description="Why, pointing to the evidence")


class LessonInput(BaseModel):
    """Step 2: the lesson."""

    lesson: str = Field(min_length=1, max_length=300, description="One sentence")


class ReviewFailed(RuntimeError):
    """The model ended without giving its answer."""


class TradeReviewMixin:
    """The review of a closed trade. A failure never stops the Office: the trade stays to be reviewed."""

    def queue_missing_trade_reviews(self) -> None:
        """At startup: queue the reviews lost when the previous process stopped."""
        for trade in self.db.trades_to_review():
            self.db.queue_trade_review(trade["id"], trade["ticker"], self.get_now_iso())

    def _run_trade_review(self, task: ScheduledTask) -> None:
        """Review the trade of the task; after a failure, try again later (1 minute, 2, 4... up to a day)."""
        try:
            self._review_trade(int(task.data["trade_id"]))
        except RunCancelled:
            logger.info("Review task %s stopped with the engine: it is queued again at the next start", task.task_id)
        except Exception as exc:
            retry = self.get_now() + min(timedelta(minutes=2 ** min(task.attempts, 11)), timedelta(days=1))
            logger.exception("Review task %s failed, next attempt at %s", task.task_id, retry)
            self.db.mark_scheduled_task(
                int(task.task_id), "pending", next_attempt_ts=retry.isoformat().replace("+00:00", "Z")
            )
            if task.attempts == 0:
                self.db.add_inbox("warning", f"{task.reason} failed and will be retried: {exc}", ts=self.get_now_iso())

    def _review_trade(self, trade_id: int) -> None:
        if self.db.has_agent_review(trade_id):
            return
        trade = self.db.get_trade(trade_id)
        known, sources = self._known_before_entry(trade)
        if trade["exit_price"] is None or trade["exit_reason"] == "reconciled_unknown":
            self._save_review(trade, "not_assessable", "Written by the system: the exit price is unknown.", None, sources)
            return
        if sources["proposal_id"] is None and sources["dossier_version"] is None:
            reason = "Written by the system: no thesis or proposal was recorded before the entry."
            self._save_review(trade, "not_assessable", reason, None, sources)
            return

        author = f"ticker:{trade['ticker']}"
        check_daily_budget(self.db, self.settings, author, self.get_now())
        spec = build_agent_spec(author, self.settings, self.llm_env, self.db)
        prompt, prompt_hash = load_prompt("trade_review", db=self.db)
        spec = spec.model_copy(update={"system_prompt": prompt, "prompt_hash": prompt_hash})

        # Two separate runs: when the model judges the decision, the result is nowhere in its context.
        first = f"Step 1. Judge the decision to buy {trade['ticker']} with what was known then:\n{known}"
        verdict = self._ask(spec, trade, first, "judge_decision", DecisionInput)
        second = (
            f"{known}\n\nYour judgement of the decision, already recorded: {json.dumps(verdict)}\n\n"
            f"Step 2. The result:\n{json.dumps(self._result(trade), indent=1)}\nWrite the lesson."
        )
        lesson = self._ask(spec, trade, second, "record_lesson", LessonInput)["lesson"]
        self._save_review(trade, verdict["decision_quality"], verdict["reasoning"], lesson, sources)

    def _known_before_entry(self, trade: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        """What was known when the entry order was created: the text for the model, and where it comes from."""
        order = self.db.get_order(trade["entry_order_id"])
        until, ticker = order["created_ts"], trade["ticker"]
        proposal = self.db.connection.execute(
            "SELECT * FROM proposals WHERE id = ?", (order["proposal_id"],)
        ).fetchone()
        dossier = self.db.dossier_before(ticker, until)
        messages = self.db.cycle_messages_before(proposal["cycle_id"], until) if proposal else []
        news = self.db.news_before(ticker, until)
        known = {
            "date": until,
            "order": json.loads(order["draft_json"]),
            "proposal": {
                "direction": proposal["direction"],
                "conviction": proposal["conviction"],
                "agent_reason": proposal["reason"],
                "portfolio_manager_reason": proposal["decision_reason"],
            } if proposal else "not recorded",
            "dossier": {name: dossier[name] for name in DOSSIER_SECTIONS if name in dossier} if dossier else "not recorded",
            "messages": [f"{m['ts']} {m['author']}: {m['text'][:MAX_MESSAGE_CHARS]}" for m in messages],
            "news": [f"{n['published_at']} {n['headline']}" for n in news],
        }
        sources = {
            "known_until": until,
            "proposal_id": proposal["id"] if proposal else None,
            "dossier_version": dossier["version"] if dossier else None,
            "message_ids": [m["id"] for m in messages],
            "news_ids": [n["id"] for n in news],
        }
        return json.dumps(known, indent=1, ensure_ascii=False), sources

    def _result(self, trade: dict[str, Any]) -> dict[str, Any]:
        """The facts of the exit, calculated from the trade."""
        pnl = trade_pnl(trade)
        # A placeholder stop (the real one was unreadable at entry) says nothing about the risk taken.
        real_stop = all(event.get("stop_source") != "fallback" for event in json.loads(trade["events_json"]))
        multiple = trade_r_multiple(trade, pnl) if real_stop else None
        return {
            "entry_price": trade["entry_price"],
            "exit_price": trade["exit_price"],
            "exit_reason": trade["exit_reason"],
            "pnl": round(pnl, 2),
            "multiple_of_initial_risk": round(multiple, 2) if multiple is not None else "unknown",
            "days": round(trade_days(trade), 1),
        }

    def _ask(self, spec: AgentSpec, trade: dict[str, Any], text: str, tool_name: str, form: type[BaseModel]) -> dict[str, Any]:
        """Run the agent with one tool, which only collects its answer, and return that answer."""
        answers: list[dict[str, Any]] = []

        def collect(**answer: Any) -> str:
            answers.append(answer)
            return "recorded"

        chat_id = self.db.get_or_create_chat(spec.name, trade["ticker"])

        def log_reply(reply: ModelReply) -> None:
            if self.registry:
                self.registry.enqueue(llm_call_record(spec, chat_id, reply, self.get_now_iso()))

        tool = ToolSpec(name=tool_name, description=form.__doc__ or "", input_model=form, fn=collect)
        try:
            self.backend.run(
                spec,
                [ChatMessage(role="user", content=text)],
                [tool],
                run_tool=lambda call: execute_tool([tool], call),
                max_replies=MAX_REPLIES,
                on_reply=log_reply,
                keep_going=lambda: not answers,
                labels={"ticker": trade["ticker"], "trade_id": trade["id"], "chat_id": chat_id},
            )
        except HarnessError:
            if not answers:
                raise
        if not answers:
            raise ReviewFailed(f"The model did not call {tool_name}")
        return answers[0]

    def _save_review(
        self, trade: dict[str, Any], quality: str, reasoning: str, lesson: str | None, sources: dict[str, Any]
    ) -> None:
        """Store the agent's review, unless another run got there first."""
        author = f"ticker:{trade['ticker']}"
        with self.db.transaction():
            if self.db.has_agent_review(trade["id"]):
                return
            self.db.insert_trade_review(trade["id"], author, quality, reasoning, lesson, sources, self.get_now_iso())
            if self.event_log is not None:
                payload = {"trade_id": trade["id"], "ticker": trade["ticker"], "decision_quality": quality}
                self.event_log.append("trade.reviewed", f"trade:{trade['id']}", payload, author)
