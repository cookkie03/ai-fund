"""Bootstrap module for Agent Office: wiring real components and test fixtures."""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Mapping
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

from agents.fake_backend import ScriptedBackend
from agents.harness import AgentHarness
from agents.pi_harness import PiHarness
from config.office_settings import (
    OfficeSettings,
    load_office_settings,
)
from config.paths import resolve_db_path
from data.market_data_setup import CacheMarketDataAdapter, build_data_cache
from execution.broker_adapters import AlpacaBracketAdapter, SafeBrokerReader
from execution.order_flow import OrderFlow
from execution.order_types import BracketBroker
from execution.trade_manager import TradeManager
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment, BrokerReader, MarketData
from workflows.agent_specs import build_agent_spec
from workflows.office import Office

logger = logging.getLogger(__name__)


def _with_saved_settings(db: OfficeDB, defaults: OfficeSettings) -> OfficeSettings:
    """Settings saved from the cockpit (settings_versions) win over the defaults at every start.

    Without this, a model or budget chosen in Settings applied live and was lost at the next
    restart.
    """
    try:
        from config.settings_store import SettingsStore

        return SettingsStore(db, defaults).active_settings()
    except Exception:
        logger.exception("saved settings not applicable, using defaults")
        return defaults


# Q (Luca): why only Alpaca, and not brokers in general?
# A: Alpaca is the only broker written so far. This function returns two general contracts, BracketBroker
#    (sends orders) and BrokerReader (reads the account), so a second broker is chosen here and
#    build_office does not change (issue #62). The other places that still assume Alpaca are listed in
#    wiki/artifacts/audit-codice/config-brokers-analysis.md
def _connect_broker(env: Mapping[str, str]) -> tuple[BracketBroker, BrokerReader]:
    """The account's broker: one object that sends orders and one that only reads the account."""
    # Imported here because the Alpaca SDK is slow to load and tests do not need it.
    from brokers.alpaca import AlpacaBroker, alpaca_client, get_alpaca_credentials

    keys = get_alpaca_credentials(env)
    if not keys["configured"]:
        raise RuntimeError("ALPACA_API_KEY and ALPACA_SECRET_KEY must be set to run the engine")
    if not keys["trading_url"]:
        raise RuntimeError("ALPACA_TRADING_URL must be set to run the engine")
    client = alpaca_client(keys["api_key"], keys["secret_key"], keys["trading_url"])
    return AlpacaBracketAdapter(client), SafeBrokerReader(AlpacaBroker(client))


def _build_harness(name: str, env: Mapping[str, str], db: OfficeDB) -> AgentHarness:
    """The program that runs the agents, chosen by ``agent_harness`` in config/office.toml."""

    def record_run(run: dict[str, Any]) -> None:
        # The Runtime attaches the event log to the DB after this function has returned.
        event_log = getattr(db, "event_log", None)
        if event_log is not None:
            event_log.append(type="agent.run_finished", subject=f"run:{run['run_id']}", payload=run,
                             actor=run["agent"])

    if name == "pi":
        return PiHarness(env, on_run=record_run)
    raise ValueError(f"Unknown agent_harness '{name}' in config/office.toml: the only one available is 'pi'")


def build_office(
    settings: OfficeSettings | None = None,
    env: Mapping[str, str] | None = None,
    event_log: Any = None,
) -> Office:
    """Build production-grade Office instance wiring real components.

    Never exposes broker credentials or flags to agents.
    """
    env_map = os.environ if env is None else env

    if settings is None:
        toml_path = Path("config/office.toml")
        if toml_path.is_file():
            settings = load_office_settings(toml_path)
        else:
            settings = OfficeSettings()

    # 1. OfficeDB at configured DB path
    resolved_path = resolve_db_path(env_map)
    if resolved_path != Path(":memory:"):
        resolved_path.parent.mkdir(parents=True, exist_ok=True)
    db = OfficeDB(resolved_path)
    factory_settings = settings
    settings = _with_saved_settings(db, settings)

    # 2. RegistryWriter
    registry = RegistryWriter(db)

    # 3. Agents and the program that runs them
    for agent_name in settings.agents:
        spec = build_agent_spec(agent_name, settings, env_map, db)
        db.register_agent(
            name=agent_name,
            role=agent_name,
            config={"model": spec.model, "endpoint": spec.endpoint, "effort": spec.effort},
            prompt_hash=spec.prompt_hash,
        )
    backend = _build_harness(settings.agent_harness, env_map, db)

    # 4. DataCache with real providers lazily imported
    data_cache = build_data_cache(db, env_map)
    market_data = CacheMarketDataAdapter(data_cache)

    # 5. Broker
    bracket_broker, broker_reader = _connect_broker(env_map)

    # 6. OrderFlow & TradeManager
    trade_manager = TradeManager(db=db, broker=bracket_broker, event_log=event_log)
    order_flow = OrderFlow(
        db=db,
        broker=bracket_broker,
        approval_mode=settings.approval_mode,
        event_log=event_log,
        trade_manager=trade_manager,
        broker_reader=broker_reader,
    )

    # 7. AgentEnvironment factory
    def env_factory(cycle_id: int | None = None) -> AgentEnvironment:
        return AgentEnvironment(
            db=db,
            market_data=market_data,
            broker_reader=broker_reader,
            min_trading_days=settings.scheduled_task_min_days,
            max_trading_days=settings.scheduled_task_max_days,
            bar_timeframe=settings.market.bar_timeframe,
            max_position_fraction=_max_position_fraction,
        )

    def _max_position_fraction() -> Decimal:
        from execution.risk_limits import active_gate_limits

        return active_gate_limits(db, settings.limits).max_position_size

    office = Office(
        db=db,
        backend=backend,
        env_factory=env_factory,
        order_flow=order_flow,
        settings=settings,
        registry=registry,
        event_log=event_log,
        llm_env=env_map,
    )

    office.factory_settings = factory_settings

    # Attach convenience references for CLI
    office.trade_manager = trade_manager  # type: ignore[attr-defined]
    office.data_cache = data_cache  # type: ignore[attr-defined]
    office.broker_reader = broker_reader  # type: ignore[attr-defined]
    office.bracket_broker = bracket_broker  # type: ignore[attr-defined]

    return office


def build_test_office(
    db: OfficeDB | None = None,
    backend: AgentHarness | None = None,
    market_data: MarketData | None = None,
    broker: Any | None = None,
    broker_reader: BrokerReader | None = None,
    settings: OfficeSettings | None = None,
    clock: Callable[[], datetime] | datetime | None = None,
    approval_mode: str = "auto",
    sleep_fn: Callable[[float], None] | None = None,
    event_log: Any = None,
) -> Office:
    """Build test Office wired with fakes for isolated, fast unit testing."""
    from tests.fakes.bracket_broker import FakeBracketBroker

    test_db = db or OfficeDB(":memory:")
    test_broker = broker or FakeBracketBroker()

    if broker_reader is None:
        reader_src = test_broker if hasattr(test_broker, "get_account") else FakeBracketBroker()
        test_reader: BrokerReader = SafeBrokerReader(reader_src)
    else:
        test_reader = broker_reader

    if market_data is None:
        from tests.workflows.test_office import FakeMarketData

        test_market_data: MarketData = FakeMarketData()
    else:
        test_market_data = market_data

    # Q (Luca): is all this structure really needed?
    # A: part of it. This is the only file that chooses the real parts (database, LLM, data, broker) and
    #    joins them, so every other file can be tested with fake ones. build_test_office does the same with
    #    fakes; it repeats some lines and would sit better among the tests. What can go and what stays:
    #    wiki/artifacts/audit-codice/config-brokers-analysis.md
    test_backend = backend or ScriptedBackend([])
    test_settings = settings or OfficeSettings(approval_mode=approval_mode)  # type: ignore[arg-type]

    trade_manager = TradeManager(db=test_db, broker=test_broker, event_log=event_log)
    order_flow = OrderFlow(
        db=test_db,
        broker=test_broker,
        approval_mode=test_settings.approval_mode,
        event_log=event_log,
        trade_manager=trade_manager,
        broker_reader=test_reader,
    )

    def env_factory(cycle_id: int | None = None) -> AgentEnvironment:
        return AgentEnvironment(
            db=test_db,
            market_data=test_market_data,
            broker_reader=test_reader,
            clock=clock if callable(clock) else None,
            now=clock if not callable(clock) else None,
            min_trading_days=test_settings.scheduled_task_min_days,
            max_trading_days=test_settings.scheduled_task_max_days,
            bar_timeframe=test_settings.market.bar_timeframe,
        )

    kwargs: dict[str, Any] = {
        "db": test_db,
        "backend": test_backend,
        "env_factory": env_factory,
        "order_flow": order_flow,
        "clock": clock,
        "settings": test_settings,
        "event_log": event_log,
    }
    if sleep_fn is not None:
        kwargs["sleep_fn"] = sleep_fn

    office = Office(**kwargs)

    # Attach convenience references
    office.trade_manager = trade_manager  # type: ignore[attr-defined]
    office.data_cache = None  # type: ignore[attr-defined]
    office.broker_reader = test_reader  # type: ignore[attr-defined]
    office.bracket_broker = test_broker  # type: ignore[attr-defined]

    return office
