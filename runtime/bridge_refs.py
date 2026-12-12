"""Extracting the entity references (tickers, orders, agents) that a Bridge reply mentions."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass


def extract_refs(text: str, items: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Extract standard entity references from message text."""
    refs: list[dict[str, Any]] = []
    seen: set[tuple[str, Any]] = set()

    # Ticker mentions: 2-5 uppercase letters preceded by space or start, e.g. NVDA, AAPL, MSFT, AMD
    for m in re.finditer(r"\b([A-Z]{2,5})\b", text):
        sym = m.group(1)
        if sym not in (
            "OK",
            "PM",
            "P&L",
            "ATR",
            "SMA",
            "EMA",
            "RSI",
            "MACD",
            "USD",
            "EUR",
            "SL",
            "TP",
            "LLM",
            "SSE",
            "UI",
            "DB",
        ):
            key = ("ticker", sym)
            if key not in seen:
                seen.add(key)
                refs.append({"type": "ticker", "id": sym, "label": sym})

    # Order mentions: e.g. order #12
    for m in re.finditer(r"(?:ordine|order)\s*(?:#|n\.\s*|id\s*)?(\d+)", text, re.IGNORECASE):
        oid = int(m.group(1))
        key = ("order", oid)
        if key not in seen:
            seen.add(key)
            refs.append({"type": "order", "id": oid, "label": f"Order #{oid}"})

    # Trade mentions: e.g. trade #5
    for m in re.finditer(r"trade\s*(?:#|n\.\s*|id\s*)?(\d+)", text, re.IGNORECASE):
        tid = int(m.group(1))
        key = ("trade", tid)
        if key not in seen:
            seen.add(key)
            refs.append({"type": "trade", "id": tid, "label": f"Trade #{tid}"})

    # Proposal mentions: e.g. proposal #3
    for m in re.finditer(r"(?:proposta|proposal)\s*(?:#|n\.\s*|id\s*)?(\d+)", text, re.IGNORECASE):
        pid = int(m.group(1))
        key = ("proposal", pid)
        if key not in seen:
            seen.add(key)
            refs.append({"type": "proposal", "id": pid, "label": f"Proposal #{pid}"})

    # Agent mentions: e.g. @technical_analyst or Technical Analyst
    agent_map = {
        "portfolio_manager": "Portfolio Manager",
        "technical_analyst": "Technical Analyst",
        "fundamental_analyst": "Fundamental Analyst",
        "market_analyst": "Market Analyst",
        "sentiment_analyst": "Sentiment Analyst",
        "risk_analyst": "Risk Analyst",
    }
    lower_text = text.lower()
    for aid, label in agent_map.items():
        if aid in lower_text or label.lower() in lower_text:
            key = ("agent", aid)
            if key not in seen:
                seen.add(key)
                refs.append({"type": "agent", "id": aid, "label": label})

    return refs
