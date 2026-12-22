"""Bridge Agent runner executing conversational turns in the background Runtime worker."""

from __future__ import annotations

import concurrent.futures
import json
import logging
import threading
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from agents.backend import AgentSpec, ChatMessage, ToolCall
from agents.harness import AgentHarness, HarnessError, ModelReply, RunCancelled, execute_tool
from runtime.bridge_briefing import UNREPORTED_CALL_COST, BridgeBriefingMixin
from runtime.bridge_refs import extract_refs
from runtime.bridge_tools import build_bridge_tools

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


class BridgeRunner(BridgeBriefingMixin):
    """Manages background reasoning turns and tool interactions for the Bridge Agent."""

    def __init__(
        self,
        runtime: Runtime,
        backend: AgentHarness | None = None,
        max_workers: int = 2,
        turn_budget_steps: int = 10,
    ) -> None:
        self.runtime = runtime
        self._backend = backend
        self.turn_budget_steps = turn_budget_steps
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=max_workers)
        self._lock = threading.Lock()
        self._active_conversations: set[int] = set()
        self._queued_conversations: set[int] = set()
        self._cancel: dict[int, threading.Event] = {}  # one per running conversation

    @property
    def backend(self) -> AgentHarness:
        if self._backend is not None:
            return self._backend
        return self.runtime.office.backend

    def set_backend(self, backend: AgentHarness) -> None:
        self._backend = backend

    def request_stop(self, conversation_id: int) -> bool:
        """Interrupt the running turn, even while the model is answering."""
        with self._lock:
            if conversation_id in self._active_conversations:
                self._cancel[conversation_id].set()
                return True
            return False

    def enqueue_turn(self, conversation_id: int) -> None:
        """Schedule a reasoning turn for the given conversation in the background worker."""
        with self._lock:
            if conversation_id in self._active_conversations:
                self._queued_conversations.add(conversation_id)
                return
            self._start_turn(conversation_id)

    def _start_turn(self, conversation_id: int) -> None:
        """Hand the turn to a worker thread; the caller holds the lock."""
        self._active_conversations.add(conversation_id)
        self._cancel[conversation_id] = threading.Event()
        self._executor.submit(self._run_conversation_turn, conversation_id)

    def _get_daily_bridge_cost(self) -> float:
        conn = self.runtime.office.db.connection
        today = datetime.now(UTC).date().isoformat()
        row = conn.execute(
            "SELECT SUM(cost) AS total_cost FROM llm_calls WHERE agent = 'bridge' AND date(ts) = ?",
            (today,),
        ).fetchone()
        return float(row["total_cost"] or 0.0) if row else 0.0

    def _show_status(self, conversation_id: int, status: str, tool: str | None = None) -> None:
        """Tell the cockpit what the Bridge is doing."""
        event_log = getattr(self.runtime.office.db, "event_log", None)
        if event_log:
            event_log.append(
                "bridge.status",
                f"bridge_conv:{conversation_id}",
                {"conversation_id": conversation_id, "status": status, "tool": tool},
                actor="bridge",
            )

    def _say(self, conversation_id: int, kind: str, text: str) -> None:
        """Save a plain message of the Bridge and show it in the cockpit."""
        db = self.runtime.office.db
        now_iso = self.runtime.office.get_now_iso()
        msg_id = db.append_bridge_message(
            conversation_id=conversation_id, author="bridge", kind=kind, text=text, ts=now_iso
        )
        event_log = getattr(db, "event_log", None)
        if event_log:
            message = {
                "id": msg_id,
                "conversation_id": conversation_id,
                "author": "bridge",
                "kind": kind,
                "text": text,
                "ts": now_iso,
                "context": None,
                "refs": [],
                "action": None,
            }
            event_log.append(
                "bridge.message",
                f"bridge_conv:{conversation_id}",
                {"conversation_id": conversation_id, "message": message},
                actor="bridge",
            )

    def _log_reply(self, spec: AgentSpec, reply: ModelReply) -> None:
        """Record tokens and cost; a cost the provider does not report is estimated, so the budget counts it."""
        cost = reply.usage.cost
        self.runtime.office.db.log_llm_call(
            agent="bridge",
            model=spec.model,
            tokens_in=reply.usage.prompt_tokens,
            tokens_out=reply.usage.completion_tokens,
            cost=cost if cost is not None else UNREPORTED_CALL_COST,
            duration_ms=reply.duration_ms,
            prompt_hash=spec.prompt_hash,
            ts=self.runtime.office.get_now_iso(),
        )

    def _run_conversation_turn(self, conversation_id: int) -> None:
        db = self.runtime.office.db
        event_log = getattr(db, "event_log", None)

        try:
            # 1. Update status to thinking and broadcast
            db.update_bridge_conversation(conversation_id, status="thinking")
            self._show_status(conversation_id, "thinking")

            # 2. Check daily budget
            cfg = self.runtime.office.settings.get_agent("bridge")
            daily_limit = getattr(cfg, "daily_budget", 10.0) or 10.0
            current_cost = self._get_daily_bridge_cost()
            if current_cost >= daily_limit:
                self._say(
                    conversation_id,
                    "error",
                    f"Bridge agent daily budget reached (${current_cost:.2f} / ${daily_limit:.2f}).",
                )
                return

            # 3. Build toolset and spec
            proposed_action_ids: list[int] = []

            def on_action(act_id: int) -> None:
                proposed_action_ids.append(act_id)

            tools = build_bridge_tools(
                runtime=self.runtime,
                conversation_id=conversation_id,
                on_action_proposed=on_action,
            )

            from bootstrap import build_agent_spec

            spec = build_agent_spec("bridge", self.runtime.office.settings, self.runtime.env, self.runtime.office.db)

            # 4. Load conversation messages for context
            db_messages = db.list_bridge_messages(conversation_id, limit=50)
            chat_context: list[ChatMessage] = []
            for m in db_messages:
                role = (
                    "assistant"
                    if m["author"] == "bridge"
                    else ("user" if m["author"] == "luca" else "system")
                )
                content = m["text"]
                if m["kind"] == "agent_relay":
                    content = f"[Relay from {m['author']}]: {content}"
                chat_context.append(ChatMessage(role=role, content=content))

            # 5. Let the agent work
            def run_tool(call: ToolCall) -> str:
                self._show_status(conversation_id, "tool", call.name)
                text = execute_tool(tools, call)
                self._show_status(conversation_id, "thinking")
                return text

            try:
                final_content = self.backend.run(
                    spec,
                    chat_context,
                    tools,
                    run_tool=run_tool,
                    max_replies=self.turn_budget_steps,
                    on_reply=lambda reply: self._log_reply(spec, reply),
                    cancel=self._cancel[conversation_id],
                    labels={"conversation_id": conversation_id},
                ).content
            except RunCancelled as exc:
                self._say(conversation_id, "text", "Turn interrupted on request.")
                final_content = _last_text(exc.messages)
            except HarnessError as exc:
                logger.exception("Bridge turn failed")
                self._say(conversation_id, "error", f"Error while processing the turn: {exc}")
                final_content = _last_text(exc.messages)

            # 6. Save final message if any content was returned
            if final_content:
                now_iso = self.runtime.office.get_now_iso()
                refs = extract_refs(final_content)
                act_id = proposed_action_ids[-1] if proposed_action_ids else None
                act_dict = db.get_bridge_action(act_id) if act_id else None

                msg_kind = "action" if act_dict is not None else "text"
                msg_id = db.append_bridge_message(
                    conversation_id=conversation_id,
                    author="bridge",
                    kind=msg_kind,
                    text=final_content,
                    ts=now_iso,
                    refs=refs,
                    action_id=act_id,
                )

                action_payload = None
                if act_dict:
                    action_payload = {
                        "id": act_dict["id"],
                        "command": act_dict["command"],
                        "payload": json.loads(act_dict["payload_json"])
                        if act_dict.get("payload_json")
                        else {},
                        "summary": act_dict["summary"],
                        "capital": bool(act_dict["capital"]),
                        "status": act_dict["status"],
                        "preview": json.loads(act_dict["preview_json"])
                        if act_dict.get("preview_json")
                        else None,
                        "result_reasons": json.loads(act_dict["result_reasons_json"])
                        if act_dict.get("result_reasons_json")
                        else [],
                        "decided_ts": act_dict["decided_ts"],
                        "decided_by": act_dict["decided_by"],
                    }

                msg_payload = {
                    "id": msg_id,
                    "conversation_id": conversation_id,
                    "author": "bridge",
                    "kind": msg_kind,
                    "text": final_content,
                    "ts": now_iso,
                    "context": None,
                    "refs": refs,
                    "action": action_payload,
                }

                if event_log:
                    event_log.append(
                        "bridge.message",
                        f"bridge_conv:{conversation_id}",
                        {"conversation_id": conversation_id, "message": msg_payload},
                        actor="bridge",
                    )

            # Auto-title conversation if needed
            conv = db.get_bridge_conversation(conversation_id)
            if conv and conv["title"].endswith("..."):
                # Look for tickers in refs or messages
                msgs = db.list_bridge_messages(conversation_id)
                all_refs = [r for m in msgs for r in (m.get("refs") or [])]
                tickers = [r["id"] for r in all_refs if r.get("type") == "ticker"]

                lower_title = conv["title"].lower()
                if tickers:
                    ticker = tickers[0]
                    if "close" in lower_title or "sell" in lower_title:
                        new_title = f"Close {ticker}"
                    elif "portfolio" in lower_title:
                        new_title = f"Portfolio and {ticker}"
                    else:
                        new_title = f"Analysis {ticker}"
                elif "portfolio" in lower_title:
                    new_title = "Portfolio Analysis"
                else:
                    # Clean provisional title without cutting words mid-way
                    clean = conv["title"].removesuffix("...").strip()
                    words = clean.split()
                    short_words = []
                    cur_len = 0
                    for w in words:
                        if cur_len + len(w) + (1 if short_words else 0) > 30:
                            break
                        short_words.append(w)
                        cur_len += len(w) + (1 if len(short_words) > 1 else 0)
                    new_title = " ".join(short_words) if short_words else clean[:30]

                db.update_bridge_conversation(conversation_id, title=new_title)
                if event_log:
                    updated_conv = db.get_bridge_conversation(conversation_id)
                    event_log.append(
                        "bridge.conversation",
                        f"bridge_conv:{conversation_id}",
                        {"conversation": updated_conv},
                        actor="bridge",
                    )

        except Exception:
            logger.exception("Unhandled error in bridge conversation turn")
        finally:
            # 7. Reset status to idle and handle queued turns
            db.update_bridge_conversation(conversation_id, status="idle")
            self._show_status(conversation_id, "idle")

            with self._lock:
                self._active_conversations.discard(conversation_id)
                self._cancel.pop(conversation_id, None)
                if conversation_id in self._queued_conversations:
                    self._queued_conversations.discard(conversation_id)
                    self._start_turn(conversation_id)


def _last_text(messages: list[ChatMessage]) -> str:
    """The last thing the agent said in an interrupted run: it may explain an action it proposed."""
    texts = [m.content for m in messages if m.role == "assistant" and m.content]
    return texts[-1] if texts else ""
