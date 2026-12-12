"""Tools of the Technical Analyst."""

from __future__ import annotations

import logging
from collections.abc import Callable
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from analysis.indicators import (
    average_true_range,
    exponential_moving_average,
    moving_average_convergence_divergence,
    pivot_points,
    relative_strength_index,
    simple_moving_average,
)
from tools import schemas
from tools.serialize import serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

logger = logging.getLogger(__name__)


def add_technical_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Technical Analyst."""
    def handle_quote(ticker: str) -> Any:
        return serialize(env.market_data.quote(ticker.upper().strip()))

    tools.append(
        make_tool(
            name="quote",
            description="Fetch current market quote for a ticker.",
            input_model=schemas.QuoteInput,
            handler=handle_quote,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_ohlcv(ticker: str, interval: str | None = None, limit: int = 100) -> Any:
        return serialize(
            env.market_data.ohlcv(ticker.upper().strip(), interval=interval or env.bar_timeframe, limit=limit)
        )

    tools.append(
        make_tool(
            name="ohlcv",
            description="Fetch historical OHLCV bars for a ticker.",
            input_model=schemas.OHLCVInput,
            handler=handle_ohlcv,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_indicators(
        ticker: str, indicators: list[str] | None = None
    ) -> dict[str, Any]:
        sym = ticker.upper().strip()
        bars = env.market_data.ohlcv(sym, interval=env.bar_timeframe, limit=150)
        if not bars:
            return {"ticker": sym, "error": "No OHLCV bars available"}

        highs = [Decimal(str(b["h"])) for b in bars]
        lows = [Decimal(str(b["l"])) for b in bars]
        closes = [Decimal(str(b["c"])) for b in bars]

        req = [ind.upper() for ind in indicators] if indicators else [
            "SMA",
            "EMA",
            "RSI",
            "MACD",
            "ATR",
            "PIVOT",
        ]

        results: dict[str, Any] = {"ticker": sym}

        if "SMA" in req and len(closes) >= 20:
            sma20 = simple_moving_average(closes, window=20)
            results["sma20"] = float(sma20[-1]) if sma20 else None
        if "EMA" in req and len(closes) >= 20:
            ema20 = exponential_moving_average(closes, window=20)
            results["ema20"] = float(ema20[-1]) if ema20 else None
        if "RSI" in req and len(closes) > 14:
            rsi14 = relative_strength_index(closes, window=14)
            results["rsi14"] = float(rsi14[-1]) if rsi14 else None
        if "MACD" in req and len(closes) >= 26:
            try:
                macd_line, sig_line, hist = moving_average_convergence_divergence(closes)
                results["macd"] = {
                    "macd": float(macd_line[-1]) if macd_line else None,
                    "signal": float(sig_line[-1]) if sig_line else None,
                    "hist": float(hist[-1]) if hist else None,
                }
            except Exception as err:
                logger.debug("MACD not computable: %s", err)
        if "ATR" in req and len(closes) > 14:
            atr14 = average_true_range(highs, lows, closes, window=14)
            results["atr14"] = float(atr14[-1]) if atr14 else None
        if "PIVOT" in req and highs and lows and closes:
            pivots = pivot_points(highs, lows, closes)
            if pivots:
                p, s1, s2, r1, r2 = pivots[-1]
                results["pivot"] = {
                    "pivot": float(p),
                    "s1": float(s1),
                    "s2": float(s2),
                    "r1": float(r1),
                    "r2": float(r2),
                }

        return results

    tools.append(
        make_tool(
            name="indicators",
            description=(
                "Compute technical indicators on the fly (SMA, EMA, RSI, MACD, ATR, pivot)."
            ),
            input_model=schemas.IndicatorsInput,
            handler=handle_indicators,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
