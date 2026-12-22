"""Reasoning effort: which levels a model accepts, and the one closest to the level chosen in Settings."""

from __future__ import annotations

import logging

import httpx

logger = logging.getLogger(__name__)

# Every level known today, from the least to the most reasoning.
LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]


def provider_efforts(endpoint: str, api_key: str, model: str) -> list[str]:
    """The levels the provider declares for the model, or an empty list if it declares none.

    OpenRouter lists them in ``GET /models``: ``{"id": "x", "reasoning": {"supported_efforts": ["high", "low"]}}``.
    """
    try:
        response = httpx.get(f"{endpoint}/models", headers={"Authorization": f"Bearer {api_key}"}, timeout=5.0)
        response.raise_for_status()
        for entry in response.json()["data"]:
            if entry["id"] == model:
                return (entry.get("reasoning") or {}).get("supported_efforts") or []
    except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
        # Not every OpenAI-compatible server has this list: the agent runs with the chosen level.
        logger.warning("Effort levels of %s not readable: %s", model, exc)
    return []


def closest_effort(wanted: str, supported: list[str]) -> str:
    """The supported level nearest to ``wanted``; between two equally near, the lower (cheaper) one.

    >>> closest_effort("medium", ["high", "minimal"])
    'high'
    """
    known = [level for level in LEVELS if level in supported and level != "none"]
    if not known or wanted not in LEVELS:
        return wanted
    return min(known, key=lambda level: abs(LEVELS.index(level) - LEVELS.index(wanted)))
