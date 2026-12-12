"""Tools of the Market Analyst."""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from scheduling.tasks import clamp_schedule_date
from tools import schemas
from tools.serialize import serialize

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment

logger = logging.getLogger(__name__)


def add_market_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools of the Market Analyst."""
    def handle_news_by_theme_db(theme: str, limit: int = 10) -> Any:
        items = env.db.query_news(theme=theme, limit=limit)
        if not items and env.market_data:
            # A provider error reaches the agent as a tool error: an empty list would read as "no news".
            return serialize(env.market_data.news(theme=theme.strip(), limit=limit))
        for it in items:
            try:
                env.db.log_news_usage(news_id=it["id"], agent=agent_name, kind="read", cycle_id=cycle_id, chat_id=chat_id)
            except Exception as err:
                logger.warning("Recording news usage failed: %s", err)
        return serialize(items)

    def handle_macro(series_id: str) -> Any:
        return serialize(env.market_data.macro(series_id.strip()))

    tools.append(
        make_tool(
            name="macro",
            description="Fetch macroeconomic time series data.",
            input_model=schemas.MacroInput,
            handler=handle_macro,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_news_by_theme(theme: str, limit: int = 10) -> Any:
        return handle_news_by_theme_db(theme=theme, limit=limit)

    tools.append(
        make_tool(
            name="news_by_theme",
            description="Fetch news articles by macro or sector theme.",
            input_model=schemas.NewsByThemeInput,
            handler=handle_news_by_theme,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_econ_calendar(limit: int = 20) -> Any:
        return serialize(env.market_data.econ_calendar(limit=limit))

    tools.append(
        make_tool(
            name="econ_calendar",
            description="Fetch upcoming economic calendar events.",
            input_model=schemas.EconCalendarInput,
            handler=handle_econ_calendar,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_sector_perf() -> Any:
        return serialize(env.market_data.sector_perf())

    tools.append(
        make_tool(
            name="sector_perf",
            description="Fetch sector performance figures.",
            input_model=schemas.SectorPerfInput,
            handler=handle_sector_perf,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_set_sector_view(sector: str, view: str) -> dict[str, Any]:
        sec_clean = sector.strip()
        v_clean = view.strip()
        now_iso = env._now_iso()

        # 1. Record in sector_performance
        env.db.connection.execute(
            """
            INSERT INTO sector_performance (sector, ts, perf_json, source, fetched_at)
            VALUES (?, ?, ?, 'market_analyst', ?)
            ON CONFLICT(sector, ts, source) DO UPDATE SET
                perf_json = excluded.perf_json,
                fetched_at = excluded.fetched_at
            """,
            (sec_clean, now_iso[:10], v_clean, now_iso),
        )

        # 2. Update ticker_state for all securities belonging to this sector
        sec_rows = env.db.connection.execute(
            "SELECT symbol FROM securities WHERE UPPER(sector) = UPPER(?)",
            (sec_clean,),
        ).fetchall()
        updated_tickers = []
        for row in sec_rows:
            sym = row["symbol"].upper()
            st = env._get_or_create_ticker_state(sym)
            st["sector_view"] = v_clean
            env.db.set_ticker_state(sym, st, updated_ts=now_iso)
            updated_tickers.append(sym)

        return {
            "status": "updated",
            "sector": sec_clean,
            "view": v_clean,
            "securities_updated": len(updated_tickers),
            "tickers": updated_tickers,
        }

    tools.append(
        make_tool(
            name="set_sector_view",
            description=(
                "Update the market outlook for a sector so cycles on tickers "
                "in that sector receive it (US 77)."
            ),
            input_model=schemas.SetSectorViewInput,
            handler=handle_set_sector_view,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_schedule_task(chat: str, when: str, reason: str) -> dict[str, Any]:
        try:
            requested_dt = datetime.fromisoformat(when.replace("Z", "+00:00"))
        except Exception as exc:
            raise ValueError(f"Invalid ISO datetime format for 'when': {when}") from exc

        if requested_dt.tzinfo is None:
            requested_dt = requested_dt.replace(tzinfo=UTC)

        clamped_dt = clamp_schedule_date(
            requested=requested_dt,
            now=env.get_now(),
            min_trading_days=env.min_trading_days,
            max_trading_days=env.max_trading_days,
            calendar=env.calendar,
        )
        clamped_iso = clamped_dt.isoformat().replace("+00:00", "Z")
        task_id = env.db.enqueue_scheduled_task(
            agent=agent_name,
            chat=chat.strip(),
            when_ts=clamped_iso,
            source="agent",
            reason=reason.strip(),
        )
        return {
            "status": "scheduled",
            "task_id": task_id,
            "chat": chat.strip(),
            "when": clamped_iso,
            "reason": reason.strip(),
        }

    tools.append(
        make_tool(
            name="schedule_task",
            description=(
                "Schedule a future task for Market Analyst with date clamped by "
                "trading calendar."
            ),
            input_model=schemas.ScheduleTaskInput,
            handler=handle_schedule_task,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
