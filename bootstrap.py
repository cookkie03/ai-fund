"""Bootstrap module for Agent Office: wiring real components and test fixtures."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

from agents.backend import (
    AgentBackend,
    AgentSpec,
    ChatMessage,
    NonTransientBackendError,
    OpenAICompatibleBackend,
    StepResult,
    ToolSpec,
    TransientBackendError,
)
from agents.fake_backend import ScriptedBackend
from config.office_settings import (
    OfficeSettings,
    load_office_settings,
    resolve_agent_llm,
)
from config.settings_store import get_nested
from data.cache import DataCache
from data.symbols import IssuerSiblings, SymbolResolver
from execution.order_flow import BracketBroker, OrderFlow
from execution.trade_manager import TradeManager
from prompts.loader import load_prompt
from storage.office_db import OfficeDB
from storage.registry import RegistryWriter
from tools.environment import AgentEnvironment, BrokerReader, MarketData
from workflows.office import Office

logger = logging.getLogger(__name__)

class RoutingBackend(AgentBackend):
    """Routes step() calls to an agent-specific backend based on office settings."""

    def __init__(
        self,
        backends: dict[str, AgentBackend],
        default_backend: AgentBackend,
    ) -> None:
        self.backends = backends
        self.default_backend = default_backend

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        backend = self.backends.get(agent.name, self.default_backend)
        return backend.step(agent, chat_context, tools)


_FALLBACK_STATUSES = ("HTTP 401", "HTTP 402", "HTTP 403", "HTTP 404", "HTTP 429")


def _worth_falling_back(exc: Exception) -> bool:
    """Provider-side failures (credit, auth, rate limit, outage) move to the next endpoint.

    A 400 is a malformed request (our bug): another provider would not fix it.
    """
    if isinstance(exc, TransientBackendError):
        return True
    return isinstance(exc, NonTransientBackendError) and any(s in str(exc) for s in _FALLBACK_STATUSES)


class FallbackBackend(AgentBackend):
    """Tries the account's other LLM endpoints, in order, when the default one fails."""

    def __init__(self, primary: AgentBackend, fallbacks: Sequence[tuple[str, str, AgentBackend]]) -> None:
        self.primary = primary
        self.fallbacks = list(fallbacks)  # (base_url, model, backend)

    def step(
        self,
        agent: AgentSpec,
        chat_context: list[ChatMessage],
        tools: Sequence[ToolSpec],
    ) -> StepResult:
        try:
            return self.primary.step(agent, chat_context, tools)
        except Exception as exc:
            if not self.fallbacks or not _worth_falling_back(exc):
                raise
            last: Exception = exc
        for base_url, model, backend in self.fallbacks:
            spec = agent.model_copy(update={"endpoint": base_url, "model": model or agent.model})
            try:
                result = backend.step(spec, chat_context, tools)
                logger.info("LLM fallback: %s ha risposto con %s", agent.name, spec.model)
                return result
            except Exception as exc:
                if not _worth_falling_back(exc):
                    raise
                last = exc
        raise last


def _llm_fallbacks(env_map: Mapping[str, str]) -> list[tuple[str, str, AgentBackend]]:
    try:
        items = json.loads(env_map.get("LLM_FALLBACKS") or "[]")
    except ValueError:
        return []
    return [
        (str(i["base_url"]), str(i.get("model") or ""), OpenAICompatibleBackend(api_key=i.get("api_key") or None))
        for i in items
        if isinstance(i, dict) and i.get("base_url")
    ]


def resolve_db_path(env: Mapping[str, str] | None = None) -> Path:
    """Single unified resolver for the OfficeDB database file path.

    Defaults to ``<data_dir>/trading-agent.db`` where the data directory is
    ``/data`` in the image (``TRADING_AGENT_DATA_DIR``) and ``./data`` in local
    dev.  ``TRADING_AGENT_DB`` may still override the database file path (used
    by tests with ``:memory:`` or tmp paths).
    """
    from storage.auth import data_dir as _data_dir

    env_map = os.environ if env is None else env
    path_str = env_map.get("TRADING_AGENT_DB")
    if path_str:
        if path_str == ":memory:":
            return Path(":memory:")
        return Path(path_str).resolve()
    return _data_dir(env_map) / "trading-agent.db"


class SafeBrokerReader:
    """Sanitizes broker account and positions so no broker account details leak to agents."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def get_account(self) -> dict[str, Any]:
        if hasattr(self._inner, "get_account"):
            acc = self._inner.get_account()
            if hasattr(acc, "equity"):
                equity = float(acc.equity)
                cash = float(acc.cash)
                buying_power = float(getattr(acc, "buying_power", cash))
            elif isinstance(acc, dict):
                equity = float(acc.get("equity", 0.0))
                cash = float(acc.get("cash", 0.0))
                buying_power = float(acc.get("buying_power", cash))
            else:
                equity = 100000.0
                cash = 50000.0
                buying_power = cash
        else:
            equity = 100000.0
            cash = 50000.0
            buying_power = cash

        return {
            "equity": equity,
            "cash": cash,
            "buying_power": buying_power,
        }

    def get_positions(self) -> list[dict[str, Any]]:
        if hasattr(self._inner, "get_positions"):
            positions = self._inner.get_positions()
        else:
            positions = []
        res: list[dict[str, Any]] = []
        for p in positions:
            get = p.get if isinstance(p, dict) else (lambda k, d=None, _p=p: getattr(_p, k, d))
            qty = get("qty")
            if qty is None:
                qty = get("quantity", 0)
            qty_f = float(qty or 0)
            entry = _opt_float(get("avg_entry_price", get("average_entry_price")))
            price = _opt_float(get("current_price"))
            market_value = _opt_float(get("market_value"))
            if market_value is None and price is not None:
                market_value = price * qty_f
            cost_basis = _opt_float(get("cost_basis"))
            if not cost_basis and entry is not None:
                cost_basis = entry * qty_f
            unrealized = _opt_float(get("unrealized_pl", get("unrealized_profit_loss")))
            res.append(
                {
                    "symbol": str(get("symbol", "")).upper(),
                    "qty": qty_f,
                    "market_value": market_value or 0.0,
                    "cost_basis": cost_basis or 0.0,
                    "avg_entry_price": entry,
                    "current_price": price,
                    "unrealized_pl": unrealized,
                }
            )
        return res

    def get_orders(self, query: Any = None) -> list[Any]:
        if hasattr(self._inner, "get_orders"):
            return list(self._inner.get_orders(query))
        return []


def _opt_float(value: Any) -> float | None:
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


class CacheMarketDataAdapter:
    """Adapts DataCache into the MarketData protocol expected by AgentEnvironment."""

    def __init__(self, cache: DataCache) -> None:
        self.cache = cache

    def quote(self, symbol: str) -> dict[str, Any]:
        """Latest daily bar as a quote. Raises if no real data exists: never invents a price."""
        bars = self.cache.get("prices_ohlcv", key=symbol.upper(), interval="1d")
        if not bars:
            raise RuntimeError(f"nessun dato di prezzo disponibile per {symbol.upper()}")
        latest = bars[-1]
        return {
            "symbol": symbol.upper(),
            "price": float(latest["c"]),
            "close": float(latest["c"]),
            "high": float(latest["h"]),
            "low": float(latest["l"]),
            "volume": float(latest["v"]),
            "ts": latest.get("ts"),
        }

    def ohlcv(
        self, symbol: str, interval: str = "1d", limit: int = 100
    ) -> list[dict[str, Any]]:
        """Most recent `limit` bars in ascending time order."""
        bars = list(self.cache.get("prices_ohlcv", key=symbol.upper(), interval=interval))
        return bars[-limit:] if limit > 0 else bars

    def news(
        self, symbol: str | None = None, theme: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]:
        key = symbol.upper() if symbol else (theme or "macro")
        try:
            items = self.cache.get("news", key=key)
            return list(items)[:limit]
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def ratings(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("ratings", key=symbol.upper()))
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def insiders(self, symbol: str, limit: int = 20) -> list[dict[str, Any]]:
        try:
            return list(self.cache.get("insider", key=symbol.upper()))[:limit]
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def financials(self, symbol: str) -> dict[str, Any] | list[dict[str, Any]]:
        try:
            res = self.cache.get("fundamentals", key=symbol.upper())
            if len(res) > 0 and isinstance(res[0], dict):
                return res[0]
            return list(res)
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return {}

    def earnings_dates(self, symbol: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("earnings", key=symbol.upper()))
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def macro(self, series_id: str) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("macro_series", key=series_id))
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def econ_calendar(self, limit: int = 20) -> list[dict[str, Any]]:
        try:
            return list(self.cache.get("econ_calendar"))[:limit]
        except Exception as exc:
            logger.warning("dati non disponibili: %s", exc)
            return []

    def sector_perf(self) -> list[dict[str, Any]] | dict[str, Any]:
        try:
            return list(self.cache.get("sector_performance"))
        except Exception:
            return []


class AlpacaBracketAdapter:
    """Adapts Alpaca TradingClient to the BracketBroker protocol without leaking URLs."""

    def __init__(self, trading_client: Any) -> None:
        self._client = trading_client

    def submit_bracket(
        self,
        client_order_id: str,
        symbol: str,
        side: str,
        qty: Decimal,
        limit_price: Decimal,
        take_profit: Decimal,
        stop_loss: Decimal,
    ) -> str:
        from alpaca.trading.enums import OrderSide, TimeInForce
        from alpaca.trading.requests import LimitOrderRequest, StopLossRequest, TakeProfitRequest

        order_side = OrderSide.BUY if side.lower() == "buy" else OrderSide.SELL
        req = LimitOrderRequest(
            symbol=symbol,
            qty=str(qty),
            side=order_side,
            time_in_force=TimeInForce.DAY,
            limit_price=str(limit_price),
            order_class="bracket",
            take_profit=TakeProfitRequest(limit_price=float(take_profit)),
            stop_loss=StopLossRequest(stop_price=str(stop_loss)),
            client_order_id=client_order_id,
        )
        res = self._client.submit_order(req)
        return str(res.id)

    def _leg_id(self, parent_id: str, kind: str) -> str:
        """Id of the stop-loss or take-profit leg of a bracket (the parent has neither)."""
        parent = self._client.get_order_by_id(parent_id)
        for leg in getattr(parent, "legs", None) or []:
            order_type = str(getattr(leg, "order_type", getattr(leg, "type", ""))).lower()
            is_stop = "stop" in order_type
            if (kind == "stop") == is_stop:
                return str(leg.id)
        raise RuntimeError(f"gamba {kind} non trovata per l'ordine {parent_id}")

    def modify_stop(self, broker_order_id: str, stop: Decimal) -> None:
        from alpaca.trading.requests import ReplaceOrderRequest

        req = ReplaceOrderRequest(stop_price=float(stop))
        self._client.replace_order_by_id(self._leg_id(broker_order_id, "stop"), req)

    def modify_take_profit(self, broker_order_id: str, take_profit: Decimal) -> None:
        from alpaca.trading.requests import ReplaceOrderRequest

        req = ReplaceOrderRequest(limit_price=float(take_profit))
        self._client.replace_order_by_id(self._leg_id(broker_order_id, "tp"), req)

    def cancel(self, broker_order_id: str) -> None:
        self._client.cancel_order_by_id(broker_order_id)

    def close_position(
        self,
        *,
        client_order_id: str,
        symbol: str,
        qty: Decimal,
        order_type: str,
        limit_price: Decimal | None,
        bracket_order_id: str | None,
        residual_qty: Decimal,
        residual_stop: Decimal | None,
        residual_target: Decimal | None,
    ) -> Any:
        """Vende `qty` e ripristina la protezione OCO sulla quantità residua.

        Non ancora verificato su un conto paper reale: i test usano un client finto.
        """
        from alpaca.trading.enums import OrderSide, TimeInForce
        from alpaca.trading.requests import (
            LimitOrderRequest,
            MarketOrderRequest,
            StopLossRequest,
            TakeProfitRequest,
        )

        from execution.position_exits import CloseResult

        if bracket_order_id:
            for kind in ("stop", "tp"):
                try:
                    self._client.cancel_order_by_id(self._leg_id(bracket_order_id, kind))
                except Exception:  # gamba già cancellata dal fratello OCO
                    pass
        if order_type == "limit":
            req: Any = LimitOrderRequest(
                symbol=symbol, qty=str(qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.DAY, limit_price=str(limit_price),
                client_order_id=client_order_id,
            )
        else:
            req = MarketOrderRequest(
                symbol=symbol, qty=str(qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.DAY, client_order_id=client_order_id,
            )
        res = self._client.submit_order(req)
        residual_id = None
        if residual_qty > 0 and residual_stop is not None and residual_target is not None:
            oco = LimitOrderRequest(
                symbol=symbol, qty=str(residual_qty), side=OrderSide.SELL,
                time_in_force=TimeInForce.GTC, order_class="oco",
                limit_price=str(residual_target),
                take_profit=TakeProfitRequest(limit_price=float(residual_target)),
                stop_loss=StopLossRequest(stop_price=str(residual_stop)),
                client_order_id=f"{client_order_id}-res",
            )
            residual_id = str(self._client.submit_order(oco).id)
        return CloseResult(broker_order_id=str(res.id), status="submitted",
                           residual_order_id=residual_id)

    def find_by_client_id(self, client_order_id: str) -> Any | None:
        try:
            return self._client.get_order_by_client_id(client_order_id)
        except Exception:
            return None

    def get_order(self, broker_order_id: str) -> Any | None:
        from alpaca.trading.requests import GetOrderByIdRequest

        try:
            return self._client.get_order_by_id(broker_order_id, filter=GetOrderByIdRequest(nested=True))
        except Exception:
            return None

    def get_open_orders(self, symbol: str | None = None) -> list[Any]:
        from alpaca.trading.enums import QueryOrderStatus
        from alpaca.trading.requests import GetOrdersRequest

        req = GetOrdersRequest(
            status=QueryOrderStatus.OPEN,
            symbols=[symbol] if symbol else None,
        )
        try:
            return list(self._client.get_orders(req))
        except Exception:
            return []

    def is_market_open(self) -> bool:
        try:
            clock = self._client.get_clock()
            return bool(clock.is_open)
        except Exception:
            return True


def _openbb_credentials(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Credenziali OpenBB del conto: ``OPENBB_<CAMPO_MAIUSCOLO>`` dall'env del conto.

    Considera tutti i campi di ``obb.user.credentials``. Con un ``env``
    esplicito (il conto) legge solo quello, mai lo store globale dei segreti.
    Non espone mai i valori.
    """
    from openbb import obb

    from storage.secrets import SecretsManager

    credentials = obb.user.credentials
    fields = getattr(type(credentials), "model_fields", None)
    names = list(fields) if isinstance(fields, dict) else [
        n for n in vars(credentials) if not n.startswith("_")
    ]
    manager = SecretsManager()
    mapping: dict[str, str] = {}
    for field in names:
        value = manager.get("OPENBB_" + field.upper(), env=env)
        if value:
            mapping[field] = value
    return mapping


def _make_earnings_fetcher(method: Any) -> Any:
    """Adatta ``get_earnings_calendar`` al contratto del fetcher di DataCache.

    Il cache chiama ``fetcher(symbol)`` per kind ``earnings``: traduce il
    simbolo nella lista ``tickers`` del comando OpenBB.
    """

    def fetcher(symbol: str | None = None, **kwargs: Any) -> Any:
        tickers = [symbol] if symbol else None
        return method(tickers=tickers)

    return fetcher


def _lazy_init_data_cache(db: OfficeDB, env: Mapping[str, str] | None = None) -> DataCache:
    """Lazily importa i provider dati e popola DataCache.

    Tutti i dati coperti da OpenBB (prezzi OHLCV, fondamentali, calendario
    macro e calendario utili) passano attraverso OpenBB, mai attraverso adapter
    Yahoo diretti. Il vendor per tipo di dato è letto dalle impostazioni
    dell'ufficio (chiavi ``data.vendor.*``, section ``dati``, apply
    ``restart``), con default yfinance dove applicabile. Non esiste più lo
    switch ``DATA_PRICES_PROVIDER``.

    Le notizie restano su Alpaca + RSS a meno che ``data.vendor.news`` non
    selezioni un vendor OpenBB.
    """
    providers: dict[str, Callable[..., Any]] = {}
    env_map = os.environ if env is None else env

    # Vendor per tipo di dato dalle impostazioni dell'ufficio.
    try:
        from config.settings_store import SettingsStore

        toml_path = Path("config/office.toml")
        defaults = load_office_settings(toml_path) if toml_path.is_file() else OfficeSettings()
        # Le scelte fatte dal cockpit (settings_versions nel DB) prevalgono sui default.
        active = SettingsStore(db, defaults).active_dict()
        vendor_prices = str(get_nested(active, "data.vendor.prices") or "yfinance")
        vendor_fundamentals = str(get_nested(active, "data.vendor.fundamentals") or "yfinance")
        vendor_news = str(get_nested(active, "data.vendor.news") or "alpaca")
        vendor_macro = str(get_nested(active, "data.vendor.macro_calendar") or "nasdaq")
        vendor_earnings = str(get_nested(active, "data.vendor.earnings_calendar") or "nasdaq")
        vendor_macro_series = str(get_nested(active, "data.vendor.macro_series") or "fred")
        vendor_fx = str(get_nested(active, "data.vendor.fx") or "yfinance")
        vendor_insider = str(get_nested(active, "data.vendor.insider") or "sec")
        vendor_ratios = str(get_nested(active, "data.vendor.ratios") or "yfinance")
        vendor_ratings = str(get_nested(active, "data.vendor.ratings") or "yfinance")
        vendor_securities = str(get_nested(active, "data.vendor.securities") or "yfinance")
        vendor_sector_perf = str(get_nested(active, "data.vendor.sector_performance") or "yfinance")
    except Exception:
        vendor_prices = "yfinance"
        vendor_fundamentals = "yfinance"
        vendor_news = "alpaca"
        vendor_macro = "nasdaq"
        vendor_earnings = "nasdaq"
        vendor_macro_series = "fred"
        vendor_fx = "yfinance"
        vendor_insider = "sec"
        vendor_ratios = "yfinance"
        vendor_ratings = "yfinance"
        vendor_securities = "yfinance"
        vendor_sector_perf = "yfinance"

    # Shared objects for this account, built before the OpenBB try block so
    # they are available to the news branch even when OpenBB is unavailable.
    # SymbolResolver has no OpenBB dependency. The issuer-siblings loader
    # imports OpenBB lazily, so a missing OpenBB just means no siblings.
    symbol_resolver = SymbolResolver(conn=db.connection)

    def _load_sec_issuer_map() -> list[dict[str, Any]]:
        from openbb import obb as _obb

        from data.openbb_gateway import OpenBBGateway

        return OpenBBGateway(_obb).run("equity.search", "sec", query="")

    issuer_siblings = IssuerSiblings(conn=db.connection, loader=_load_sec_issuer_map)

    try:
        from openbb import obb

        from data.providers.openbb import OpenBBProvider
        from data.refresh import (
            adapt_fundamentals_provider,
            adapt_insider_provider,
            adapt_market_data_provider,
            adapt_ratings_provider,
            adapt_ratios_provider,
            adapt_securities_provider,
        )

        openbb_credentials = _openbb_credentials(env_map)

        def make_provider(vendor_name: str) -> OpenBBProvider:
            return OpenBBProvider(
                client=obb,
                provider=vendor_name,
                credentials=openbb_credentials,
                symbol_resolver=symbol_resolver,
            )

        # Prezzi OHLCV (default yfinance, keyless).
        prov = make_provider(vendor_prices)
        providers["prices_ohlcv"] = adapt_market_data_provider(prov)
        logger.info("provider prezzi: openbb:%s", vendor_prices)

        # Fondamentali (default yfinance, keyless).
        fund_prov = make_provider(vendor_fundamentals)
        providers["fundamentals"] = adapt_fundamentals_provider(fund_prov)
        logger.info("provider fondamentali: openbb:%s", vendor_fundamentals)

        # Calendari macro (default nasdaq) e utili (default nasdaq),
        # entrambi senza chiavi a pagamento.
        providers["econ_calendar"] = make_provider(vendor_macro).get_econ_calendar
        providers["earnings"] = _make_earnings_fetcher(
            make_provider(vendor_earnings).get_earnings_calendar
        )
        logger.info("provider calendari: macro openbb:%s, utili openbb:%s", vendor_macro, vendor_earnings)

        # Macro series basket: FRED (fred_series) when the account holds a
        # fred_api_key, otherwise keyless OECD / Federal Reserve / IMF.
        ms_prov = make_provider(vendor_macro_series)
        providers["macro_series"] = ms_prov.get_macro_series
        logger.info("provider macro_series: openbb:%s (fred=%s)", vendor_macro_series, bool(openbb_credentials.get("fred_api_key")))

        # FX rates (yfinance, keyless) stored as macro series ids FX_*.
        providers["fx"] = make_provider(vendor_fx).get_fx_rates
        logger.info("provider fx: openbb:%s", vendor_fx)

        # Per-ticker fundamental/ownership/profile kinds.
        providers["insider"] = adapt_insider_provider(make_provider(vendor_insider))
        logger.info("provider insider: openbb:%s", vendor_insider)
        providers["ratios"] = adapt_ratios_provider(make_provider(vendor_ratios))
        logger.info("provider ratios: openbb:%s", vendor_ratios)
        providers["ratings"] = adapt_ratings_provider(make_provider(vendor_ratings))
        logger.info("provider ratings: openbb:%s", vendor_ratings)
        providers["securities"] = adapt_securities_provider(make_provider(vendor_securities))
        logger.info("provider securities: openbb:%s", vendor_securities)

        # Sector performance (SPDR ETF returns, yfinance, keyless).
        providers["sector_performance"] = make_provider(vendor_sector_perf).get_sector_performance
        logger.info("provider sector_performance: openbb:%s", vendor_sector_perf)
    except Exception as exc:
        logger.warning("provider OpenBB non disponibile: %s", exc)

    # News: Alpaca + RSS di default, OpenBB solo se un vendor è selezionato.
    if vendor_news != "alpaca":
        try:
            from openbb import obb as _obb

            from data.providers.openbb import OpenBBProvider
            from data.refresh import adapt_news_provider

            news_prov = OpenBBProvider(
                client=_obb,
                provider=vendor_news,
                credentials=_openbb_credentials(env_map),
                symbol_resolver=symbol_resolver,
            )
            providers["news"] = adapt_news_provider(
                news_prov, siblings=issuer_siblings.siblings
            )
            logger.info("provider news: openbb:%s", vendor_news)
        except Exception as exc:
            logger.warning("provider news OpenBB non disponibile: %s", exc)
    else:
        try:
            from data.providers.alpaca_news import AlpacaNewsProvider
            from data.refresh import adapt_news_provider

            api_key = env_map.get("ALPACA_API_KEY", "")
            secret_key = env_map.get("ALPACA_SECRET_KEY", "")
            if not (api_key and secret_key):
                raise RuntimeError("ALPACA_API_KEY/ALPACA_SECRET_KEY mancanti")
            from alpaca.data.historical.news import NewsClient

            news_prov = AlpacaNewsProvider(NewsClient(api_key=api_key, secret_key=secret_key))
            providers["news"] = adapt_news_provider(
                news_prov, siblings=issuer_siblings.siblings
            )
        except Exception as exc:
            logger.warning("provider news non disponibile: %s", exc)

    return DataCache(db=db, providers=providers)


def _with_saved_settings(db: OfficeDB, defaults: OfficeSettings) -> OfficeSettings:
    """Settings saved from the cockpit (settings_versions) win over the defaults at every start.

    Without this, a model or budget chosen in Settings applied live and was lost at the next
    restart.
    """
    try:
        from config.settings_store import SettingsStore

        return SettingsStore(db, defaults).active_settings()
    except Exception:
        logger.exception("impostazioni salvate non applicabili, uso i default")
        return defaults


def _lazy_init_alpaca_broker(env: Mapping[str, str]) -> tuple[BracketBroker, BrokerReader]:
    """Lazily initialize Alpaca broker and bracket adapter."""
    api_key = env.get("ALPACA_API_KEY", "")
    secret_key = env.get("ALPACA_SECRET_KEY", "")
    trading_url = env.get("ALPACA_TRADING_URL", "").strip()

    if not (api_key and secret_key):
        raise RuntimeError("ALPACA_API_KEY and ALPACA_SECRET_KEY must be set to run the engine")
    if not trading_url:
        raise RuntimeError("ALPACA_TRADING_URL must be set to run the engine")

    from alpaca.trading.client import TradingClient

    from brokers.alpaca import AlpacaBroker, _sdk_base_url

    client = TradingClient(
        api_key=api_key,
        secret_key=secret_key,
        url_override=_sdk_base_url(trading_url),
    )
    return AlpacaBracketAdapter(client), SafeBrokerReader(AlpacaBroker(client))


def build_agent_spec(
    agent_name: str,
    settings: OfficeSettings,
    env: Mapping[str, str] | None = None,
) -> AgentSpec:
    """Build a fully-populated AgentSpec for an agent using load_prompt.

    ``model``/``endpoint`` equal to ``"default"`` (or empty) resolve to the
    account default endpoint's model/base_url via ``resolve_agent_llm``;
    explicit values are kept unchanged.
    """
    cfg = settings.get_agent(agent_name)
    resolved_model, resolved_endpoint = resolve_agent_llm(settings, agent_name, env)
    db = getattr(settings, "db", None)
    try:
        prompt_text, prompt_hash = load_prompt(agent_name, db=db)
    except FileNotFoundError:
        prompt_text, prompt_hash = "", ""
    return AgentSpec(
        name=agent_name,
        role=agent_name,
        model=resolved_model,
        endpoint=resolved_endpoint,
        effort=cfg.effort,
        api_key_env=cfg.api_key_env,
        system_prompt=prompt_text,
        prompt_hash=prompt_hash,
    )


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
            settings = load_office_settings(toml_path, env=env_map)
        else:
            settings = OfficeSettings()

    # 1. OfficeDB at configured DB path
    resolved_path = resolve_db_path(env_map)
    if resolved_path != Path(":memory:"):
        resolved_path.parent.mkdir(parents=True, exist_ok=True)
    db = OfficeDB(resolved_path)
    settings = _with_saved_settings(db, settings)

    # 2. RegistryWriter
    registry = RegistryWriter(db)

    # 3. AgentBackend per agent from office settings
    agent_backends: dict[str, AgentBackend] = {}
    default_backend = OpenAICompatibleBackend(
        api_key=settings.resolve_api_key("portfolio_manager", env_map)
    )

    agent_specs: dict[str, AgentSpec] = {}
    for agent_name in settings.agents:
        api_key = settings.resolve_api_key(agent_name, env_map)
        agent_backends[agent_name] = OpenAICompatibleBackend(api_key=api_key)
        spec = build_agent_spec(agent_name, settings, env_map)
        agent_specs[agent_name] = spec
        db.register_agent(
            name=agent_name,
            role=agent_name,
            config={"model": spec.model, "endpoint": spec.endpoint, "effort": spec.effort},
            prompt_hash=spec.prompt_hash,
        )

    backend: AgentBackend = RoutingBackend(agent_backends, default_backend=default_backend)
    fallbacks = _llm_fallbacks(env_map)
    if fallbacks:
        backend = FallbackBackend(backend, fallbacks)

    # 4. DataCache with real providers lazily imported
    data_cache = _lazy_init_data_cache(db, env_map)
    market_data = CacheMarketDataAdapter(data_cache)

    # 5. Alpaca broker / Bracket broker lazily
    bracket_broker, broker_reader = _lazy_init_alpaca_broker(env_map)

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
    )

    # Attach convenience references for CLI
    office.trade_manager = trade_manager  # type: ignore[attr-defined]
    office.data_cache = data_cache  # type: ignore[attr-defined]
    office.broker_reader = broker_reader  # type: ignore[attr-defined]
    office.bracket_broker = bracket_broker  # type: ignore[attr-defined]
    office.agent_specs = agent_specs  # type: ignore[attr-defined]

    return office


def build_test_office(
    db: OfficeDB | None = None,
    backend: AgentBackend | None = None,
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
