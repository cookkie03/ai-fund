"""JSON-friendly conversion of tool results and the agents a tool may message."""

from __future__ import annotations

from dataclasses import asdict, is_dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any


def serialize(obj: Any) -> Any:
    """Helper to convert dataclasses, Decimals, datetimes to JSON-friendly structures."""
    if obj is None:
        return None
    if isinstance(obj, Decimal):
        return float(obj)
    if isinstance(obj, datetime):
        return obj.isoformat().replace("+00:00", "Z")
    if is_dataclass(obj) and not isinstance(obj, type):
        return {k: serialize(v) for k, v in asdict(obj).items()}
    if hasattr(obj, "model_dump"):
        return serialize(obj.model_dump())
    if isinstance(obj, (list, tuple)):
        return [serialize(x) for x in obj]
    if isinstance(obj, dict):
        return {k: serialize(v) for k, v in obj.items()}
    return obj


MESSAGEABLE_AGENTS = (
    "portfolio_manager",
    "sentiment_analyst",
    "technical_analyst",
    "fundamental_analyst",
    "risk_analyst",
    "market_analyst",
)
