"""Price bars and indicators computed on the fly for the cockpit chart."""

from __future__ import annotations

import logging
import re
from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from fastapi import Depends, FastAPI, HTTPException, Request

from analysis.indicators import (
    average_true_range,
    exponential_moving_average,
    moving_average_convergence_divergence,
    pivot_points,
    relative_strength_index,
    simple_moving_average,
)

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


def register_market_routes(app: FastAPI, _resolve_runtime: Any, verify_auth: Any) -> tuple[Any, ...]:
    """Price bars and indicators computed on the fly for the cockpit chart."""
    @app.get("/v1/read/bars", dependencies=[Depends(verify_auth)])
    def get_bars(
        request: Request,
        ticker: str,
        timeframe: str | None = None,
        start: datetime | None = None,
        end: datetime | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        rt = _resolve_runtime(request)
        timeframe = (
            timeframe if timeframe is not None else rt.office.settings.market.bar_timeframe
        )
        if not ticker.strip() or not timeframe.strip() or limit < 1 or limit > 10000:
            raise HTTPException(status_code=422, detail="Invalid ticker, timeframe or limit")
        if (start and start.tzinfo is None) or (end and end.tzinfo is None):
            raise HTTPException(status_code=422, detail="Dates must include a timezone")
        if start and end and start > end:
            raise HTTPException(status_code=422, detail="start must precede end")
        rows = rt.office.get_env().market_data.ohlcv(
            ticker.strip().upper(), interval=timeframe, limit=0
        )
        bars = []
        for row in rows:
            ts = datetime.fromisoformat(row["ts"].replace("Z", "+00:00"))
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=UTC)
            if (start and ts < start) or (end and ts > end):
                continue
            bars.append(
                {
                    "time": int(ts.timestamp()),
                    "open": row["o"],
                    "high": row["h"],
                    "low": row["l"],
                    "close": row["c"],
                    "volume": row["v"],
                }
            )
        return sorted(bars, key=lambda bar: bar["time"])[-limit:]

    @app.get("/v1/read/indicators", dependencies=[Depends(verify_auth)])
    def get_indicators(
        request: Request,
        ticker: str,
        names: str = "ema20,rsi14,atr14",
        timeframe: str | None = None,
        limit: int = 100,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> dict[str, Any]:
        rt = _resolve_runtime(request)
        timeframe = (
            timeframe if timeframe is not None else rt.office.settings.market.bar_timeframe
        )
        selected = get_bars(
            request=request, ticker=ticker, timeframe=timeframe, start=start, end=end, limit=limit
        )
        bars = get_bars(
            request=request, ticker=ticker, timeframe=timeframe, end=end, limit=10000
        )
        highs = [Decimal(str(b["high"])) for b in bars]
        lows = [Decimal(str(b["low"])) for b in bars]
        closes = [Decimal(str(b["close"])) for b in bars]
        series = [b["time"] for b in bars]
        out: dict[str, list[float | None]] = {}
        for raw in names.split(","):
            name = raw.strip().lower()
            if not name:
                continue
            match = re.fullmatch(r"(ema|sma|rsi|atr)(\d+)", name)
            if match and not 1 <= int(match.group(2)) <= 10000:
                raise HTTPException(status_code=422, detail="Invalid indicator window")
            if m := re.match(r"^ema(\d+)$", name):
                w = int(m.group(1))
                vals = exponential_moving_average(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^rsi(\d+)$", name):
                w = int(m.group(1))
                vals = relative_strength_index(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^atr(\d+)$", name):
                w = int(m.group(1))
                vals = average_true_range(highs, lows, closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif m := re.match(r"^sma(\d+)$", name):
                w = int(m.group(1))
                vals = simple_moving_average(closes, window=w)
                pad = [None] * (len(closes) - len(vals))
                out[name] = pad + [float(v) for v in vals]
            elif name == "macd":
                if len(closes) >= 26:
                    line, sig, hist = moving_average_convergence_divergence(closes)
                    pad_line = [None] * (len(closes) - len(line))
                    pad_sig = [None] * (len(closes) - len(sig))
                    pad_hist = [None] * (len(closes) - len(hist))
                    out["macd_line"] = pad_line + [float(v) for v in line]
                    out["macd_signal"] = pad_sig + [float(v) for v in sig]
                    out["macd_hist"] = pad_hist + [float(v) for v in hist]
                else:
                    out["macd_line"] = [None] * len(closes)
                    out["macd_signal"] = [None] * len(closes)
                    out["macd_hist"] = [None] * len(closes)
            elif name == "pivot":
                if highs and lows and closes:
                    pts = pivot_points(highs, lows, closes)
                    out["pivot_p"] = [float(p[0]) for p in pts]
                    out["pivot_s1"] = [float(p[1]) for p in pts]
                    out["pivot_s2"] = [float(p[2]) for p in pts]
                    out["pivot_r1"] = [float(p[3]) for p in pts]
                    out["pivot_r2"] = [float(p[4]) for p in pts]
                else:
                    for k in ("pivot_p", "pivot_s1", "pivot_s2", "pivot_r1", "pivot_r2"):
                        out[k] = [None] * len(closes)
            else:
                raise HTTPException(status_code=422, detail=f"Indicator '{name}' unsupported")
        selected_times = {bar["time"] for bar in selected}
        indexes = [i for i, ts in enumerate(series) if ts in selected_times]
        return {
            "ticker": ticker.strip().upper(),
            "timeframe": timeframe,
            "series": [series[i] for i in indexes],
            "indicators": {name: [values[i] for i in indexes] for name, values in out.items()},
        }

    return get_bars, get_indicators
