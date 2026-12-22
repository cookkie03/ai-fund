"""Pydantic DTOs returned by the read model, and the draft field reader they share."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


def _draft_float(draft: dict[str, Any], *keys: str) -> float | None:
    """First numeric value among ``keys`` (order drafts store entry/stop/quantity)."""
    for key in keys:
        value = draft.get(key)
        if value is not None:
            try:
                return float(value)
            except (TypeError, ValueError):
                continue
    return None

class HealthDTO(BaseModel):
    account_label: str = "default"
    runtime_version: str = "0.1.0"
    halted: bool = False
    broker_stream_connected: bool = False
    broker_configured: bool = False
    next_scheduler_due_ts: str | None = None
    db_size_bytes: int = 0
    last_event_id: int = 0


class PortfolioSnapshotDTO(BaseModel):
    ts: str
    equity: float
    cash: float
    positions: list[dict[str, Any]] = Field(default_factory=list)


class OrderEventDTO(BaseModel):
    id: int
    order_id: int
    ts: str
    event: str
    detail: dict[str, Any] = Field(default_factory=dict)


class OrderDTO(BaseModel):
    id: int
    ticker: str
    side: str
    qty: float
    order_type: str
    limit_price: float | None = None
    stop_loss: float | None = None
    take_profit: float | None = None
    client_order_id: str
    broker_order_id: str | None = None
    proposal_id: int | None = None  # None: order made by hand, or from before the link was recorded
    status: str
    approval_status: str
    draft_hash: str | None = None
    draft_json: dict[str, Any] = Field(default_factory=dict)
    rejection_reason: str | None = None
    created_ts: str
    updated_ts: str | None = None
    events: list[OrderEventDTO] = Field(default_factory=list)


class TradeDTO(BaseModel):
    id: int
    ticker: str
    entry_order_id: int
    exit_order_id: int | None = None
    entry_price: float
    exit_price: float | None = None
    qty: float
    exit_reason: str | None = None
    opened_ts: str
    closed_ts: str | None = None
    pnl: float | None = None
    r_multiple: float | None = None
    duration_s: float | None = None
    proposed_by: str | None = None
    stop_price: float | None = None
    target_price: float | None = None
    qty_remaining: float | None = None


class MessageDTO(BaseModel):
    id: int
    chat_id: int
    author: str
    ts: str
    text: str
    kind: str
    cycle_id: int | None = None


class CycleDTO(BaseModel):
    id: int
    ticker: str
    status: str
    opened_ts: str
    closed_ts: str | None = None
    outcome: str | None = None
    budget_used: dict[str, Any] = Field(default_factory=dict)
    messages: list[MessageDTO] = Field(default_factory=list)


class WatchlistItemDTO(BaseModel):
    ticker: str
    added_by: str
    added_ts: str
    note: str | None = None


class InboxItemDTO(BaseModel):
    id: int
    ts: str
    kind: str
    text: str
    read: bool


class ScheduledTaskDTO(BaseModel):
    id: int
    agent: str
    chat: str
    when_ts: str
    source: str
    reason: str
    data: dict[str, Any] = Field(default_factory=dict)
    status: str
    attempts: int
    next_attempt_ts: str | None = None
    merged_into: int | None = None
