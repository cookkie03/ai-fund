"""Messaging tools: agents talking to each other and to ticker agents."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas
from tools.serialize import MESSAGEABLE_AGENTS, serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_messaging_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Messaging tools: agents talking to each other and to ticker agents."""
    def handle_send_message(
        to_agent: str, ticker_or_theme: str, text: str
    ) -> dict[str, Any]:
        target_role = env._normalize_role(to_agent.strip())
        canonical = {"pm": "portfolio_manager"}.get(target_role, target_role)
        ticker_target = to_agent.strip() if to_agent.strip().startswith("ticker:") else None
        if ticker_target:
            canonical = ticker_target
            if canonical != f"ticker:{ticker_or_theme.upper().strip()}":
                raise ValueError("Ticker recipient must match the chat topic")
        if canonical not in MESSAGEABLE_AGENTS and not ticker_target:
            raise ValueError(
                f"unknown recipient '{to_agent}'. Valid: "
                f"{', '.join(MESSAGEABLE_AGENTS)}"
            )
        target_agent = canonical
        topic = ticker_or_theme.strip()

        if role == "ticker_agent" and agent_name != f"ticker:{topic.upper()}":
            raise ValueError("Ticker agent cannot message another ticker")

        # If request is to Market Analyst on a ticker, deliver into the chat of the
        # ticker's SECTOR
        if target_role == "market_analyst":
            row = env.db.connection.execute(
                "SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)",
                (topic,),
            ).fetchone()
            if row and row["sector"]:
                topic = row["sector"]

        dest_chat_id = env.db.get_or_create_chat(target_agent, topic)
        msg_id = env.db.append_message(
            chat_id=dest_chat_id,
            author=agent_name,
            text=text,
            kind="original",
            cycle_id=cycle_id,
            ts=env._now_iso(),
        )
        env._increment_cycle_budget(cycle_id, "messages")
        return {
            "status": "delivered",
            "to_agent": target_agent,
            "chat_id": dest_chat_id,
            "topic": topic,
            "message_id": msg_id,
        }

    tools.append(
        make_tool(
            name="send_message",
            description=(
                "Send a message to another agent. If sent to market_analyst on a ticker, "
                "delivers into the sector chat."
            ),
            input_model=schemas.SendMessageInput,
            handler=handle_send_message,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_call_subagent(task: str) -> dict[str, Any]:
        env._increment_cycle_budget(cycle_id, "subagents")
        if env.subagent_caller is not None:
            result = env.subagent_caller(task)
        else:
            result = f"Delegated subagent task: {task}"
        return {"task": task, "result": serialize(result)}

    tools.append(
        make_tool(
            name="call_subagent",
            description="Delegate a bounded read-only task to a subagent.",
            input_model=schemas.CallSubagentInput,
            handler=handle_call_subagent,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
