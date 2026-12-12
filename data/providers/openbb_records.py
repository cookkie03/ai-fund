"""Normalizing OpenBB records: UTC timestamps, floats, vendor lists and wide-to-long rows."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any
from ..models import FundamentalObservation, PriceBar
from ..openbb_gateway import OpenBBGateway, OpenBBGatewayError
from ..symbols import SymbolResolver



def as_utc(value: Any) -> datetime:
    if isinstance(value, date) and not isinstance(value, datetime):
        value = datetime.combine(value, time.min)
    elif hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if not isinstance(value, datetime):
        raise TypeError("OpenBB response dates must be date or datetime values")
    if value.tzinfo is None or value.utcoffset() is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def require_aware_utc(value: datetime, name: str) -> None:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError(f"{name} must be timezone-aware")


def to_float(value: Any) -> float | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    try:
        result = float(str(value).strip().rstrip("%").replace(",", "") if isinstance(value, str) else value)
    except (TypeError, ValueError):
        return None
    return None if result != result else result  # NaN -> None


def split_vendors(value: str) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()]


def wide_record(records: Sequence[Any]) -> dict[str, Any]:
    """Flatten a one-row OpenBB result (yfinance metrics/consensus) into
    {field: value}: numbers NaN-safe, strings kept, None and ids dropped."""
    data: dict[str, Any] = {}
    for r in records:
        if not isinstance(r, dict):
            continue
        for key, value in r.items():
            if key in ("symbol", "currency") or value is None:
                continue
            if isinstance(value, str):
                data[key] = value
                continue
            num = to_float(value)
            if num is not None:
                data[key] = num
    return data
