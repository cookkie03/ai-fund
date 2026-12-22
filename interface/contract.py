"""What the CLI promises to scripts and agents: exit codes and the shape of every JSON output."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, TypeAdapter

from runtime.reads.dtos import (
    CycleDTO,
    HealthDTO,
    InboxItemDTO,
    MessageDTO,
    OrderDTO,
    PortfolioSnapshotDTO,
    ScheduledTaskDTO,
    TradeDTO,
    WatchlistItemDTO,
)

# Error code -> process exit code. 0 is success.
EXIT_CODES = {
    "command_refused": 1,
    "runtime_error": 1,
    "internal_error": 1,
    "invalid_input": 2,
    "account_required": 2,
    "runtime_unavailable": 3,
    "unauthorized": 4,
    "not_found": 5,
    "confirmation_required": 6,
    "timeout": 7,
}


class AccountSummary(BaseModel):
    """One account of the instance; its ``id`` is the value of ``--account``."""

    id: str
    name: str
    status: str
    status_detail: str | None = None


class AgentStatus(BaseModel):
    """What one office agent is doing and what it used today."""

    name: str
    kind: str
    ticker: str | None = None
    model: str
    status: str
    current_task: dict[str, Any] | None = None
    last_activity_ts: str | None = None
    today_tokens: int
    today_cost: float


class ErrorDetail(BaseModel):
    code: str
    message: str
    reasons: list[str] = Field(default_factory=list)


class ErrorOutput(BaseModel):
    """Printed instead of the normal output when a command fails."""

    error: ErrorDetail


class ConfigCheck(BaseModel):
    ok: bool
    problems: list[str]


# Command -> type of its JSON output. Documents whose sections vary are plain objects.
OUTPUTS: dict[str, Any] = {
    "status": HealthDTO,
    "accounts": list[AccountSummary],
    "agents": list[AgentStatus],
    "cycles list": list[CycleDTO],
    "cycles show": CycleDTO,
    "tasks": list[ScheduledTaskDTO],
    "chat show": list[MessageDTO],
    "state show": dict[str, Any],
    "dossier list": list[dict[str, Any]],
    "dossier show": dict[str, Any],
    "proposals": list[dict[str, Any]],
    "watchlist list": list[WatchlistItemDTO],
    "orders list": list[OrderDTO],
    "orders show": OrderDTO,
    "trades list": list[TradeDTO],
    "portfolio show": PortfolioSnapshotDTO | None,
    "portfolio sync": PortfolioSnapshotDTO,
    "limits": dict[str, Any],
    "news": dict[str, Any],
    "calendar": list[dict[str, Any]],
    "briefing": dict[str, Any],
    "inbox": list[InboxItemDTO],
    "config check": ConfigCheck,
}


def describe() -> dict[str, Any]:
    """The whole contract as JSON Schema, printed by ``ai-fund schema``."""
    return {
        "exit_codes": {"ok": 0, **EXIT_CODES},
        "error": ErrorOutput.model_json_schema(),
        "outputs": {name: TypeAdapter(kind).json_schema() for name, kind in OUTPUTS.items()},
    }
