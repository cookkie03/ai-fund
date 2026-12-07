"""Test per il cablaggio di _lazy_init_data_cache: tutto OpenBB, niente Yahoo."""

from pathlib import Path
from typing import Any

import pytest

from bootstrap import _lazy_init_data_cache
from storage.office_db import OfficeDB


class _FakeCatalog:
    class _Vendor:
        def __init__(self, name, credentials):
            self.name = name
            self.credentials = credentials

    def __init__(self):
        self.vendors = [
            self._Vendor("yfinance", []),
            self._Vendor("fmp", ["fmp_api_key"]),
            self._Vendor("fred", ["fred_api_key"]),
        ]


class _FakeGateway:
    def __init__(self, obb: Any = None):
        self.obb = obb
        self.applied: dict[str, str] = {}

    def apply_credentials(self, mapping: dict[str, str]) -> None:
        self.applied.update(mapping)


class _FakeProvider:
    """Registra il vendor con cui è costruito e restituisce dati finti."""

    constructed: list[str] = []

    def __init__(self, client: Any = None, clock: Any = None, provider: str = "yfinance", credentials: Any = None, symbol_resolver: Any = None):
        _FakeProvider.constructed.append(provider)
        self.provider = provider

    def get_ohlcv_history(self, symbol, start, end, interval="1d", provider=None):
        return [{"provider": provider or self.provider, "symbol": symbol}]

    def get_fundamentals(self, symbol, provider=None):
        return [{"metric": "market_cap", "symbol": symbol}]

    def get_econ_calendar(self, start=None, end=None, provider=None):
        return [{"event": "x", "provider": provider or self.provider}]

    def get_earnings_calendar(self, start=None, end=None, tickers=None, provider=None):
        return [{"symbol": "AAPL", "provider": provider or self.provider}]

    def get_news(self, symbol=None, start=None, end=None, provider=None):
        return [{"headline": "h", "url": "u", "provider": provider or self.provider}]

    def get_macro_series(self, *args, **kwargs):
        return []

    def get_fx_rates(self, *args, **kwargs):
        return []

    def get_insider(self, *args, **kwargs):
        return []

    def get_ratios(self, *args, **kwargs):
        return []

    def get_ratings(self, *args, **kwargs):
        return []

    def get_securities(self, *args, **kwargs):
        return []

    def get_sector_performance(self, *args, **kwargs):
        return []


class _FakeSettings:
    def __init__(self, vendors: dict[str, str]):
        self._vendors = vendors

    def model_dump(self):
        return {"data": {"vendor": dict(self._vendors)}}


def _patch_openbb(monkeypatch: pytest.MonkeyPatch, vendors: dict[str, str]) -> None:
    _FakeProvider.constructed = []
    monkeypatch.setattr("data.providers.openbb.OpenBBProvider", _FakeProvider)
    monkeypatch.setattr("data.openbb_gateway.OpenBBGateway", _FakeGateway)
    monkeypatch.setattr("data.openbb_catalog.load_openbb_catalog", lambda obb: _FakeCatalog())

    class _FakeSecrets:
        def get(self, name: str, env=None) -> str | None:
            return None

    monkeypatch.setattr("storage.secrets.SecretsManager", _FakeSecrets)
    monkeypatch.setattr("bootstrap.load_office_settings", lambda path=None: _FakeSettings(vendors))
    monkeypatch.setattr("bootstrap.OfficeSettings", lambda: _FakeSettings(vendors))


def test_default_vendors_are_openbb(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _patch_openbb(
        monkeypatch,
        {
            "prices": "yfinance",
            "fundamentals": "yfinance",
            "news": "alpaca",
            "macro_calendar": "nasdaq", "earnings_calendar": "nasdaq",
        },
    )
    db = OfficeDB(tmp_path / "x.db")
    try:
        cache = _lazy_init_data_cache(db, {})
        # Prezzi, fondamentali e calendari sono registrati e backed da OpenBB.
        for kind in ("prices_ohlcv", "fundamentals", "econ_calendar", "earnings"):
            assert kind in cache.providers, f"kind mancante: {kind}"
        # News resta su Alpaca (nessuna chiave -> non registrata, nessun errore).
        assert "news" not in cache.providers
        # I vendor costruiti: yfinance, yfinance, nasdaq (macro), nasdaq (utili).
        assert _FakeProvider.constructed[:4] == ["yfinance", "yfinance", "nasdaq", "nasdaq"]
        # The extractors set covers every DB area of the canvas, keyless by default.
        for kind in ("macro_series", "insider", "ratios", "ratings", "securities", "sector_performance"):
            assert kind in cache.providers, f"kind mancante: {kind}"
    finally:
        db.close()


def test_vendor_override_from_settings(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _patch_openbb(
        monkeypatch,
        {
            "prices": "fmp",
            "fundamentals": "sec",
            "news": "benzinga",
            "macro_calendar": "fred", "earnings_calendar": "fmp",
        },
    )
    db = OfficeDB(tmp_path / "x.db")
    try:
        cache = _lazy_init_data_cache(db, {})
        assert "prices_ohlcv" in cache.providers
        assert "fundamentals" in cache.providers
        assert "econ_calendar" in cache.providers
        assert "earnings" in cache.providers
        # News: vendor OpenBB selezionato -> registrato.
        assert "news" in cache.providers
        # I vendor sono quelli impostati via settings (nessun env switch).
        assert _FakeProvider.constructed[:4] == ["fmp", "sec", "fred", "fmp"]
        assert _FakeProvider.constructed[-1] == "benzinga"
    finally:
        db.close()


def test_openbb_fetcher_uses_configured_vendor(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    _patch_openbb(
        monkeypatch,
        {"prices": "fmp", "fundamentals": "yfinance", "news": "alpaca", "macro_calendar": "nasdaq", "earnings_calendar": "nasdaq"},
    )
    db = OfficeDB(tmp_path / "x.db")
    try:
        cache = _lazy_init_data_cache(db, {})
        # Il fetcher prezzi chiama il provider con il vendor configurato (fmp).
        result = cache.providers["prices_ohlcv"]("AAPL")
        assert result == [{"provider": "fmp", "symbol": "AAPL"}]
        assert _FakeProvider.constructed[0] == "fmp"
    finally:
        db.close()


def test_no_data_prices_provider_env_switch(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # DATA_PRICES_PROVIDER non deve più influenzare la selezione.
    _patch_openbb(
        monkeypatch,
        {"prices": "yfinance", "fundamentals": "yfinance", "news": "alpaca", "macro_calendar": "nasdaq", "earnings_calendar": "nasdaq"},
    )
    monkeypatch.setenv("DATA_PRICES_PROVIDER", "openbb")
    db = OfficeDB(tmp_path / "x.db")
    try:
        _lazy_init_data_cache(db, {})
        assert _FakeProvider.constructed[:4] == ["yfinance", "yfinance", "nasdaq", "nasdaq"]
    finally:
        db.close()



def test_vendor_choice_saved_from_cockpit_wins_over_defaults(monkeypatch, tmp_path):
    """A vendor saved in settings_versions (DB) must drive the DataCache wiring."""
    import bootstrap
    from config.office_settings import OfficeSettings
    from storage.office_db import OfficeDB

    class FakeStore:
        def __init__(self, db, defaults=None):
            pass

        def active_dict(self):
            d = OfficeSettings().model_dump()
            d["data"]["vendor"]["prices"] = "polygon"
            return d

    seen: list[str] = []

    class FakeProvider:
        def __init__(self, client=None, provider="yfinance", **kwargs):
            seen.append(provider)

    monkeypatch.setattr("config.settings_store.SettingsStore", FakeStore)
    monkeypatch.setattr("data.providers.openbb.OpenBBProvider", FakeProvider)
    monkeypatch.setattr(bootstrap, "_openbb_credentials", lambda env=None: {})

    bootstrap._lazy_init_data_cache(db=OfficeDB(tmp_path / "t.db"), env={})

    assert seen[0] == "polygon"
