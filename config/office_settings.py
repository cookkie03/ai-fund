"""Office settings loaded from TOML configuration file."""

from __future__ import annotations

import os
import tomllib
from collections.abc import Mapping
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

EffortLevel = Literal["low", "medium", "high"]
ApprovalMode = Literal["auto", "manual"]


class AgentConfig(BaseModel):
    """Configuration for a single agent runtime."""

    endpoint: str = ""
    model: str = "default"
    effort: EffortLevel = "high"
    api_key_env: str | None = "LLM_API_KEY"
    system_prompt_path: str | None = None
    daily_budget: float | None = None


def default_agents() -> dict[str, AgentConfig]:
    """Default agent configuration per MVP spec:

    - Portfolio Manager: effort high
    - Bridge: effort high, daily budget
    - Specialists (Market, Sentiment, Technical, Fundamental, Risk): effort medium
    - Subagent: effort low

    `endpoint` and `api_key_env` are intentionally left at their defaults:
    `endpoint` is resolved from `LLM_BASE_URL` (or set per-agent in office.toml),
    and `api_key_env` defaults to `LLM_API_KEY`.
    """
    return {
        "portfolio_manager": AgentConfig(effort="high"),
        "bridge": AgentConfig(effort="high", daily_budget=10.0),
        "ticker_agent": AgentConfig(effort="medium"),
        "market_analyst": AgentConfig(effort="medium"),
        "sentiment_analyst": AgentConfig(effort="medium"),
        "technical_analyst": AgentConfig(effort="medium"),
        "fundamental_analyst": AgentConfig(effort="medium"),
        "risk_analyst": AgentConfig(effort="medium"),
        "subagent": AgentConfig(effort="low"),
    }


class RiskGateLimits(BaseModel):
    """Risk Gate hard limits from MVP spec."""

    max_risk_per_trade_fraction: float = 0.01  # <= 1% equity
    max_position_fraction: float = 0.10  # <= 10% equity
    max_sector_fraction: float = 0.30  # <= 30% equity
    max_open_positions: int = 30  # <= 30 positions
    min_cash_reserve_fraction: float = 0.05  # >= 5% cash reserve
    min_risk_reward_ratio: float = 1.5  # R:R >= 1.5
    earnings_embargo_days: int = 2  # no new entry within 2 trading days of earnings
    # questo embargo variable, va messa di default a 0, poi l'utente sceglie se attivarlo, cosi come tutti gli altri valori, che devono essere parametrizzabili dall'utente


class ScheduleHours(BaseModel):
    """Trading schedule and market session hours."""

    market_open: str = "09:30"
    market_close: str = "16:00"
    premarket_open: str = "09:00"
    timezone: str = "America/New_York"
    # come dicevo da qualche altra parte, di questa cosa va creata una issue che dica di parametrizzare i valori e possibilmente anche fetcharli dall'esterno a seconda del provider come valori estratti dai resolver/parser (non so come si chiamano), permettendo anche la compresenza di piu mercati oltre a quello US, di cosneguenza la presenza di piu orari di apertura e chiusurea contemporaneamente


class BudgetsConfig(BaseModel):
    """Cycle and activation budgets to prevent infinite loops."""

    cycle_budget: int = 50  # generous message and subagent budget per cycle
    market_analyst_activation_budget: int = 15  # budget per standalone Market Analyst run


class RetentionConfig(BaseModel):
    """Data and log retention policies (days)."""

    daily_prices_days: int = 1825  # 5 years, then downsample to weekly
    weekly_prices_days: int = 3650  # 10 years, then downsample to monthly
    hourly_bars_days: int = 90  # 90 days, then downsample to daily
    full_news_days: int = 90  # 90 days, then keep headline and summary
    llm_logs_days: int = 180  # 180 days, then keep metadata only


class DataVendorConfig(BaseModel):
    """OpenBB vendor per data type.

    ``yfinance`` is the default keyless vendor for prices and fundamentals.
    Calendars use the OpenBB ``nasdaq`` extension (keyless): ``macro_calendar``
    accepts multiple comma-separated vendors, merged and deduplicated (default
    ``nasdaq``, USA + 19 countries). ``fred`` is selectable but its
    ``economy.calendar`` queries each release one by one and takes minutes even
    for a single day. ``earnings_calendar`` defaults to ``nasdaq``.
    News stays on Alpaca + RSS unless an OpenBB vendor is chosen (default
    ``alpaca``).

    ``macro_series`` uses FRED (``fred_series``) when the account has a
    ``fred_api_key``, otherwise the keyless OECD / Federal Reserve / IMF
    fallbacks. The configured vendor is a hint: the effective choice between
    FRED and the keyless fallbacks is made by the provider based on the
    credential present. ``fx``, ``insider``, ``ratios``, ``ratings``,
    ``securities`` and ``sector_performance`` use keyless vendors by default
    (yfinance / sec).
    """

    prices: str = "yfinance"
    fundamentals: str = "yfinance"
    news: str = "alpaca"
    macro_calendar: str = "nasdaq"
    earnings_calendar: str = "nasdaq"
    macro_series: str = "fred"
    fx: str = "yfinance"
    insider: str = "sec"
    ratios: str = "yfinance"
    ratings: str = "yfinance"
    securities: str = "yfinance"
    sector_performance: str = "yfinance"


class DataConfig(BaseModel):
    vendor: DataVendorConfig = Field(default_factory=DataVendorConfig)


class MarketConfig(BaseModel):
    bar_timeframe: Literal["1m", "5m", "15m", "1h", "1d"] = "1h" # ne aggiungiamo di piu, mettiamo anche week, anni, ytd, ecc.. in vari tagli


class PriceAlertConfig(BaseModel):
    """Price alert thresholds evaluated at each bar close (issue #21 / slice S9)."""

    enabled: bool = True
    atr_k: float = 2.0  # movement >= k·ATR(14) since previous close
    volume_multiplier: float = 2.0  # volume >= m × average volume same time-of-day over N sessions
    volume_sessions: int = 20
    level_distance_d: float = 0.5  # price within d·ATR of stop/tp/thesis level
    gap_g: float = 1.0  # opening gap >= g·ATR
    cooldown_hours: int = 3


class EarningsAlertConfig(BaseModel):
    """Earnings alert for held positions."""

    enabled: bool = True
    window_days: int = 3  # within N trading days


class CalendarAlertConfig(BaseModel):
    """Macro calendar alert: one task per matching event scheduled before it fires."""

    enabled: bool = True
    countries: str = "United States"  # comma-separated allowlist
    importance_min: str = "high"  # low | medium | high
    keywords: str = "CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM"
    lead_minutes: int = 30


class AlertsConfig(BaseModel):
    """All alert rules, grouped by kind."""

    price: PriceAlertConfig = Field(default_factory=PriceAlertConfig)
    earnings: EarningsAlertConfig = Field(default_factory=EarningsAlertConfig)
    calendar: CalendarAlertConfig = Field(default_factory=CalendarAlertConfig)


class NewsConfig(BaseModel):
    """News ingestion settings."""

    interval_minutes: int = Field(default=15, ge=5, le=240)


_AGENT_ALIASES: dict[str, str] = {
    "pm": "portfolio_manager",
    "portfolio_manager": "portfolio_manager",
    "portfolio": "portfolio_manager",
    "market": "market_analyst",
    "market_analyst": "market_analyst",
    "sentiment": "sentiment_analyst",
    "sentiment_analyst": "sentiment_analyst",
    "technical": "technical_analyst",
    "technical_analyst": "technical_analyst",
    "fundamental": "fundamental_analyst",
    "fundamental_analyst": "fundamental_analyst",
    "risk": "risk_analyst",
    "risk_analyst": "risk_analyst",
    "bridge": "bridge",
    "subagent": "subagent",
}


class OfficeSettings(BaseModel):
    """Complete office configuration loaded from config/office.toml."""

    agent_harness: str = "pi"  # the program that runs the agents: "pi" is the only one (ADR 0010)
    agents: dict[str, AgentConfig] = Field(default_factory=default_agents)
    limits: RiskGateLimits = Field(default_factory=RiskGateLimits)
    schedule: ScheduleHours = Field(default_factory=ScheduleHours)
    budgets: BudgetsConfig = Field(default_factory=BudgetsConfig)
    retention: RetentionConfig = Field(default_factory=RetentionConfig)
    market: MarketConfig = Field(default_factory=MarketConfig)
    data: DataConfig = Field(default_factory=DataConfig)
    dossier_stale_days: dict[str, int] = Field(default_factory=lambda: {"default": 30})
    max_parallel: int = 3
    db_size_alert_mb: int = 500
    approval_mode: ApprovalMode = "auto"
    scheduled_task_min_days: int = 1
    scheduled_task_max_days: int = 60
    alerts: AlertsConfig = Field(default_factory=AlertsConfig)
    news: NewsConfig = Field(default_factory=NewsConfig)

    def get_agent(self, name: str) -> AgentConfig:
        """Retrieve agent config by standard name or common alias."""
        key = name.lower().strip().replace(" ", "_").replace("-", "_")
        canonical = "ticker_agent" if key.startswith("ticker:") else _AGENT_ALIASES.get(key, key)
        if canonical in self.agents:
            return self.agents[canonical]
        raise KeyError(f"Unknown agent: '{name}'")

    def resolve_api_key(
        self, agent_name: str, env: Mapping[str, str] | None = None
    ) -> str | None:
        """Resolve the secret API key for an agent from the environment."""
        cfg = self.get_agent(agent_name)
        if not cfg.api_key_env:
            return None
        env_map = os.environ if env is None else env
        return env_map.get(cfg.api_key_env)


def load_office_settings(
    path: str | Path = "config/office.toml",
    env: Mapping[str, str] | None = None,
) -> OfficeSettings:
    """Load and validate office settings from a TOML file.

    ``env`` defaults to ``os.environ``; an account-scoped env mapping can be
    passed so each account sees its own LLM endpoint (no cross-account leak).
    """
    p = Path(path)
    if not p.is_file():
        raise FileNotFoundError(f"Office settings file not found: {p}")
    data = tomllib.loads(p.read_text(encoding="utf-8"))
    settings = OfficeSettings.model_validate(data)
    env_map = os.environ if env is None else env
    # Agents keep their configured model/endpoint ("default" or empty included):
    # resolve_agent_llm() maps Default to the account default endpoint
    # (LLM_MODEL / LLM_BASE_URL) when the office is built, so the settings
    # still show what was chosen and a default switch reaches every Default agent.
    del env_map
    return settings


def resolve_agent_llm(
    settings: OfficeSettings,
    agent_name: str,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str]:
    """The model and endpoint a configured agent really uses, by name (see ``resolve_llm``)."""
    return resolve_llm(settings.get_agent(agent_name), env)


def resolve_llm(cfg: AgentConfig, env: Mapping[str, str] | None = None) -> tuple[str, str]:
    """The model and endpoint an agent really uses.

    ``model`` equal to ``"default"`` (case-insensitive) or empty means: use the
    account default endpoint's model (``LLM_MODEL`` from ``env``). ``endpoint``
    equal to ``"default"`` (case-insensitive) or empty means: use the account
    default endpoint's base_url (``LLM_BASE_URL`` from ``env``).

    Explicit (non-default, non-empty) values are kept unchanged.  The resolved
    endpoint's API key is read from ``LLM_API_KEY`` via ``api_key_env`` (which
    defaults to ``LLM_API_KEY``), so a ``Default`` endpoint uses the default
    endpoint's key automatically.

    Returns ``(resolved_model, resolved_endpoint)``.
    """
    env_map = os.environ if env is None else env
    default_model = env_map.get("LLM_MODEL", "").strip()
    default_base_url = env_map.get("LLM_BASE_URL", "").strip()

    resolved_model = cfg.model
    if not resolved_model or resolved_model.lower() == "default":
        resolved_model = default_model or resolved_model

    resolved_endpoint = cfg.endpoint
    if not resolved_endpoint or resolved_endpoint.lower() == "default":
        resolved_endpoint = default_base_url or resolved_endpoint

    return resolved_model, resolved_endpoint


def check_config(
    settings: OfficeSettings,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """Check configuration and environment for missing keys or invalid values.

    Returns a list of human-readable problem descriptions for the 'config check' CLI command.
    """
    problems: list[str] = []
    env_map = os.environ if env is None else env

    # 1. Check agent configurations and secrets in env
    base_url = env_map.get("LLM_BASE_URL", "").strip()
    for agent_name, agent_cfg in settings.agents.items():
        if agent_cfg.api_key_env:
            val = env_map.get(agent_cfg.api_key_env)
            if not val or not val.strip():
                problems.append(
                    f"Missing environment variable '{agent_cfg.api_key_env}' "
                    f"for agent '{agent_name}'"
                )
        # An endpoint is resolvable if LLM_BASE_URL is set or the agent carries
        # its own endpoint (set in office.toml or inherited from LLM_BASE_URL).
        own = (agent_cfg.endpoint or "").strip()
        effective_endpoint = base_url if not own or own.lower() == "default" else own
        if not effective_endpoint or not (
            effective_endpoint.startswith("http://") or effective_endpoint.startswith("https://")
        ):
            problems.append(
                f"No LLM endpoint resolvable for agent '{agent_name}' "
                f"(set LLM_BASE_URL or an endpoint for the agent)"
            )
        if not agent_cfg.model or not agent_cfg.model.strip():
            problems.append(f"Model cannot be empty for agent '{agent_name}'")
        if agent_cfg.effort not in ("low", "medium", "high"):
            problems.append(f"Invalid effort level '{agent_cfg.effort}' for agent '{agent_name}'")

    # 2. Check limits (Risk Gate)
    lim = settings.limits
    if not (0.0 < lim.max_risk_per_trade_fraction <= 1.0):
        problems.append("limits.max_risk_per_trade_fraction must be in (0, 1]")
    if not (0.0 < lim.max_position_fraction <= 1.0):
        problems.append("limits.max_position_fraction must be in (0, 1]")
    if not (0.0 < lim.max_sector_fraction <= 1.0):
        problems.append("limits.max_sector_fraction must be in (0, 1]")
    if lim.max_open_positions < 1:
        problems.append("limits.max_open_positions must be >= 1")
    if not (0.0 <= lim.min_cash_reserve_fraction < 1.0):
        problems.append("limits.min_cash_reserve_fraction must be in [0, 1)")
    if lim.min_risk_reward_ratio <= 0.0:
        problems.append("limits.min_risk_reward_ratio must be > 0")
    if lim.earnings_embargo_days < 0:
        problems.append("limits.earnings_embargo_days must be >= 0")

    # 3. Check budgets
    if settings.budgets.cycle_budget < 1:
        problems.append("budgets.cycle_budget must be >= 1")
    if settings.budgets.market_analyst_activation_budget < 1:
        problems.append("budgets.market_analyst_activation_budget must be >= 1")

    # 4. Concurrency, DB alerts, scheduled task day limits
    if settings.max_parallel < 1:
        problems.append("max_parallel must be >= 1")
    if settings.db_size_alert_mb <= 0:
        problems.append("db_size_alert_mb must be > 0")
    if settings.scheduled_task_min_days < 1:
        problems.append("scheduled_task_min_days must be >= 1")
    if settings.scheduled_task_max_days < settings.scheduled_task_min_days:
        problems.append("scheduled_task_max_days must be >= scheduled_task_min_days")

    # 5. Retention
    ret = settings.retention
    if (
        ret.daily_prices_days < 1
        or ret.weekly_prices_days < 1
        or ret.hourly_bars_days < 1
        or ret.full_news_days < 1
        or ret.llm_logs_days < 1
    ):
        problems.append("retention days must be >= 1")

    return problems
