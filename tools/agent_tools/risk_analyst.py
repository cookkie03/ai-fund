"""Tools of the Risk Analyst."""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from execution.order_draft import (
    parse_draft_json,
)
from tools import schemas

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

logger = logging.getLogger(__name__)


def add_risk_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Risk Analyst."""
    def handle_portfolio_risk() -> dict[str, Any]:
        account = env.broker_reader.get_account()
        positions = env.broker_reader.get_positions()
        equity = float(getattr(account, "equity", 0))
        cash = float(getattr(account, "cash", 0))

        pos_summaries = []
        total_market_val = 0.0
        sector_exp: dict[str, float] = {}

        for pos in positions:
            sym = (
                getattr(pos, "symbol", "")
                if hasattr(pos, "symbol")
                else pos.get("symbol", "")
            )
            mv = getattr(pos, "market_value", None)
            if mv is None:
                qty = float(getattr(pos, "quantity", 0))
                price = float(
                    getattr(pos, "current_price", 0)
                    or getattr(pos, "average_entry_price", 0)
                )
                mv = qty * price
            else:
                mv = float(mv)
            total_market_val += mv
            concentration = (mv / equity) if equity > 0 else 0.0

            # Sector lookup
            row = env.db.connection.execute(
                "SELECT sector FROM securities WHERE UPPER(symbol) = UPPER(?)", (sym,)
            ).fetchone()
            sec = row["sector"] if row and row["sector"] else "Unknown"
            sector_exp[sec] = sector_exp.get(sec, 0.0) + mv

            pos_summaries.append({
                "symbol": sym,
                "market_value": mv,
                "concentration": concentration,
                "sector": sec,
            })

        # US 85: Open risk & portfolio correlation
        symbols = [p["symbol"] for p in pos_summaries if p.get("symbol")]
        open_risk = 0.0
        # Positions whose stop could not be read: their risk is unknown, not zero.
        open_risk_unknown: list[str] = []
        for pos in positions:
            psym = (
                getattr(pos, "symbol", "")
                if hasattr(pos, "symbol")
                else pos.get("symbol", "")
            )
            pqty = float(getattr(pos, "quantity", 0) or getattr(pos, "qty", 0))
            pentry = float(
                getattr(pos, "average_entry_price", 0)
                or getattr(pos, "entry_price", 0)
            )
            order_row = env.db.connection.execute(
                "SELECT draft_json FROM orders WHERE ticker = ? AND side = 'buy' "
                "AND status IN ('submitted', 'approved', 'open') "
                "ORDER BY id DESC LIMIT 1",
                (psym,),
            ).fetchone()
            if order_row and order_row["draft_json"]:
                try:
                    dj = parse_draft_json(order_row["draft_json"])
                    if dj.get("stop"):
                        spx = float(dj["stop"])
                        if pentry > spx:
                            open_risk += (pentry - spx) * pqty
                except (ValueError, TypeError, KeyError) as exc:
                    logger.warning("Stop of the open %s order unreadable: %s", psym, exc)
                    open_risk_unknown.append(str(psym))

        # Compute pairwise correlation between returns of open position symbols
        corrs: dict[str, dict[str, float]] = {s: {} for s in symbols}
        returns_by_sym: dict[str, list[float]] = {}
        for s in symbols:
            try:
                bars = env.market_data.ohlcv(s, interval="1d", limit=30)
                if bars and len(bars) >= 2:
                    closes = [float(b.get("c", b.get("close", 0))) for b in bars]
                    rets = [
                        (closes[i] - closes[i - 1]) / closes[i - 1]
                        for i in range(1, len(closes))
                        if closes[i - 1] > 0
                    ]
                    returns_by_sym[s] = rets
            except Exception:
                logger.warning("No daily bars for %s: left out of the correlations", s, exc_info=True)

        for s1 in symbols:
            for s2 in symbols:
                if s1 == s2:
                    corrs[s1][s2] = 1.0
                elif s2 in corrs and s1 in corrs[s2]:
                    corrs[s1][s2] = corrs[s2][s1]
                else:
                    r1 = returns_by_sym.get(s1, [])
                    r2 = returns_by_sym.get(s2, [])
                    n = min(len(r1), len(r2))
                    if n >= 2:
                        x = r1[-n:]
                        y = r2[-n:]
                        mx = sum(x) / n
                        my = sum(y) / n
                        num = sum(
                            (xi - mx) * (yi - my)
                            for xi, yi in zip(x, y, strict=False)
                        )
                        dx = sum((xi - mx) ** 2 for xi in x)
                        dy = sum((yi - my) ** 2 for yi in y)
                        val = num / ((dx * dy) ** 0.5) if dx > 0 and dy > 0 else 0.0
                        corrs[s1][s2] = round(max(-1.0, min(1.0, val)), 4)
                    else:
                        corrs[s1][s2] = 0.0

        return {
            "equity": equity,
            "cash": cash,
            "cash_reserve_fraction": (cash / equity) if equity > 0 else 0.0,
            "total_exposure": total_market_val,
            "open_positions_count": len(positions),
            "open_risk": round(open_risk, 2),
            "open_risk_unknown": open_risk_unknown,
            "positions": pos_summaries,
            "sector_exposures": sector_exp,
            "correlations": corrs,
        }

    tools.append(
        make_tool(
            name="portfolio_risk",
            description=(
                "Analyze portfolio risks: exposures, concentration, "
                "open risk, and correlations (US 85)."
            ),
            input_model=schemas.PortfolioRiskInput,
            handler=handle_portfolio_risk,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_current_draft(ticker: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        state = env._get_or_create_ticker_state(sym)
        env._recompute_draft_if_possible(sym, state)
        return {"ticker": sym, "draft": state.get("draft")}

    tools.append(
        make_tool(
            name="current_draft",
            description="Inspect the current calculated order draft for a ticker.",
            input_model=schemas.CurrentDraftInput,
            handler=handle_current_draft,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
