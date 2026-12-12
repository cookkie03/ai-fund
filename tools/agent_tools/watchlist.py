"""Watchlist tools for every agent except subagents."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas
from tools.watchlist import add_to_watchlist, remove_from_watchlist

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_watchlist_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Watchlist tools for every agent except subagents."""
    def _watchlist_symbols(
        ticker: str | None, tickers: list[str] | None
    ) -> list[str]:
        syms: list[str] = []
        if ticker:
            syms.append(ticker.upper().strip())
        if tickers:
            syms.extend(t.upper().strip() for t in tickers if t.strip())
        # Preserve order, drop blanks and duplicates.
        return list(dict.fromkeys(sym for sym in syms if sym))

    def handle_watchlist_get() -> list[dict[str, Any]]:
        return env.db.list_watchlist()

    tools.append(
        make_tool(
            name="watchlist_get",
            description="Read current watchlist tickers with who added them and why.",
            input_model=schemas.WatchlistGetInput,
            handler=handle_watchlist_get,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_watchlist_add(
        ticker: str | None = None,
        tickers: list[str] | None = None,
        reason: str = "",
    ) -> list[dict[str, Any]]:
        syms = _watchlist_symbols(ticker, tickers)
        if not syms:
            raise ValueError("At least one ticker is required")
        if not reason or not reason.strip():
            raise ValueError("Reason is required when adding to the watchlist")
        with env.db.transaction():
            for sym in syms:
                add_to_watchlist(
                    env.db,
                    env.db.event_log,
                    sym,
                    reason=reason,
                    actor=agent_name,
                    added_ts=env._now_iso(),
                )
        return env.db.list_watchlist()

    tools.append(
        make_tool(
            name="watchlist_add",
            description=(
                "Add one or more tickers to the watchlist with a required reason. "
                "The reason is shown in the UI and event log."
            ),
            input_model=schemas.WatchlistAddInput,
            handler=handle_watchlist_add,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_watchlist_remove(
        ticker: str | None = None,
        tickers: list[str] | None = None,
        reason: str = "",
    ) -> list[dict[str, Any]]:
        syms = _watchlist_symbols(ticker, tickers)
        if not syms:
            raise ValueError("At least one ticker is required")
        if not reason or not reason.strip():
            raise ValueError("Reason is required when removing from the watchlist")
        with env.db.transaction():
            for sym in syms:
                remove_from_watchlist(
                    env.db,
                    env.db.event_log,
                    sym,
                    reason=reason,
                    actor=agent_name,
                )
        return env.db.list_watchlist()

    tools.append(
        make_tool(
            name="watchlist_remove",
            description=(
                "Remove one or more tickers from the watchlist with a required reason. "
                "Refuses to remove tickers with open positions."
            ),
            input_model=schemas.WatchlistRemoveInput,
            handler=handle_watchlist_remove,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    # Thin backward-compatible alias: new prompts use add/remove; the old
    # action tool stays for existing callers, plus its "set" wipe action.
    def handle_watchlist_set(
        action: str = "add",
        ticker: str | None = None,
        tickers: list[str] | None = None,
        note: str = "",
    ) -> list[dict[str, Any]]:
        syms = _watchlist_symbols(ticker, tickers)
        act = (action or "add").strip().lower()
        reason = (note or "").strip()

        if act == "set":
            target = set(syms)
            current = {str(w["ticker"]) for w in env.db.list_watchlist()}
            with env.db.transaction():
                for sym in sorted(current - target):
                    remove_from_watchlist(
                        env.db,
                        env.db.event_log,
                        sym,
                        reason=reason or "Watchlist set",
                        actor=agent_name,
                    )
                for sym in sorted(target):
                    add_to_watchlist(
                        env.db,
                        env.db.event_log,
                        sym,
                        reason=reason or "Watchlist set",
                        actor=agent_name,
                        added_ts=env._now_iso(),
                    )
            return env.db.list_watchlist()

        if act not in ("add", "remove"):
            raise ValueError(f"Invalid action: {action}")
        if not syms:
            raise ValueError("At least one ticker is required")
        if act == "remove":
            with env.db.transaction():
                for sym in syms:
                    remove_from_watchlist(
                        env.db,
                        env.db.event_log,
                        sym,
                        reason=reason or "Removed from the watchlist",
                        actor=agent_name,
                    )
        else:
            with env.db.transaction():
                for sym in syms:
                    add_to_watchlist(
                        env.db,
                        env.db.event_log,
                        sym,
                        reason=reason or "Added to the watchlist",
                        actor=agent_name,
                        added_ts=env._now_iso(),
                    )
        return env.db.list_watchlist()

    tools.append(
        make_tool(
            name="watchlist_set",
            description=(
                "Backward-compatible watchlist action tool. Prefer watchlist_add or "
                "watchlist_remove; action='set' replaces the whole watchlist."
            ),
            input_model=schemas.WatchlistSetInput,
            handler=handle_watchlist_set,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
