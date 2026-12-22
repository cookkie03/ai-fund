"""Extractors on real OpenBB record shapes: macro basket (keyless), insider, ratios, ratings, profile."""

from datetime import UTC, date, datetime

from data.cache import DataCache
from data.openbb_gateway import OpenBBGatewayError
from data.providers.openbb import OpenBBProvider
from storage.office_db import OfficeDB

_NOW = datetime(2026, 12, 7, 12, tzinfo=UTC)

# Shapes copied from live keyless OpenBB answers (2026-12-07).
_ANSWERS = {
    ("fixedincome.government.treasury_rates", "federal_reserve"): [
        {"date": date(2026, 12, 3), "month_3": 0.0434, "year_2": 0.0486, "year_10": 0.0508, "year_30": 0.0542},
    ],
    ("fixedincome.rate.effr", "federal_reserve"): [{"date": date(2026, 12, 3), "rate": 0.0389}],
    ("economy.cpi", "oecd"): [{"date": date(2026, 9, 1), "country": "united_states", "value": 0.0374}],
    ("economy.unemployment", "oecd"): [{"date": date(2026, 11, 1), "country": "united_states", "value": 0.038}],
    ("economy.gdp.real", "oecd"): [{"date": date(2026, 7, 1), "value": 25991550900000}],
    ("currency.price.historical", "yfinance"): [{"date": date(2026, 12, 7), "close": 1.0865}],
    ("equity.ownership.insider_trading", "sec"): [
        {"symbol": "AAPL", "transaction_date": date(2026, 11, 16), "owner_name": "X", "securities_transacted": 50000.0},
    ],
    ("equity.fundamental.metrics", "yfinance"): [
        {"symbol": "AAPL", "currency": "USD", "pe_ratio": 38.5, "forward_pe": float("nan"), "beta": None},
    ],
    ("equity.estimates.consensus", "yfinance"): [
        {"symbol": "AAPL", "target_high": 425.0, "recommendation": "buy", "number_of_analysts": 38},
    ],
    ("equity.profile", "yfinance"): [
        {"symbol": "AAPL", "name": "Apple Inc.", "sector": "Technology", "industry_category": "Consumer Electronics"},
    ],
}


class _Gateway:
    def __init__(self, failing: set[str] = frozenset()):
        self.calls: list[tuple[str, str, dict]] = []
        self.failing = failing

    def run(self, route, provider, **params):
        self.calls.append((route, provider, params))
        if route in self.failing:
            raise OpenBBGatewayError(f"{route} down")
        return [dict(r) for r in _ANSWERS.get((route, provider), [])]


def _provider(gateway: _Gateway, credentials=None, provider="yfinance") -> OpenBBProvider:
    p = OpenBBProvider(client=object(), clock=lambda: _NOW, provider=provider, credentials=credentials or {})
    p._gateway = gateway
    return p


def _latest(items, sid):
    return [i for i in items if i["series_id"] == sid][-1]


def test_keyless_macro_basket_maps_fields_and_units() -> None:
    gw = _Gateway()
    items = _provider(gw).get_macro_series()

    assert round(_latest(items, "DGS10")["value"], 4) == 5.08
    assert round(_latest(items, "DGS3M")["value"], 4) == 4.34
    assert round(_latest(items, "FEDFUNDS")["value"], 4) == 3.89
    assert round(_latest(items, "UNRATE")["value"], 4) == 3.8
    assert round(_latest(items, "CPI")["value"], 4) == 3.74
    assert round(_latest(items, "GDPC1")["value"], 1) == 25991.6
    assert _latest(items, "DGS10")["source"] == "openbb:federal_reserve"
    # Computed spread and FX ride along.
    assert round(_latest(items, "T10Y2Y")["value"], 4) == 0.22
    assert _latest(items, "FX_EURUSD")["value"] == 1.0865
    # One treasury call serves four series; the US is asked explicitly.
    treasury = [c for c in gw.calls if c[0] == "fixedincome.government.treasury_rates"]
    assert len(treasury) == 1
    assert all(c[2].get("country") == "united_states" for c in gw.calls if c[1] == "oecd")


def test_fred_used_only_with_key() -> None:
    gw = _Gateway()
    _provider(gw).get_macro_series()
    assert not any(c[1] == "fred" for c in gw.calls)

    gw = _Gateway()
    _provider(gw, credentials={"fred_api_key": "k"}).get_macro_series()
    assert any(c[0] == "economy.fred_series" for c in gw.calls)


def test_failing_vendor_does_not_break_basket() -> None:
    items = _provider(_Gateway(failing={"economy.cpi"})).get_macro_series()
    ids = {i["series_id"] for i in items}
    assert "CPI" not in ids and "DGS10" in ids


def test_insider_ratios_ratings_profile_shapes() -> None:
    insider = _provider(_Gateway(), provider="sec").get_insider("aapl")
    assert insider[0]["owner_name"] == "X" and insider[0]["source"] == "openbb:sec"

    p = _provider(_Gateway())
    assert p.get_ratios("AAPL")["data"] == {"pe_ratio": 38.5}
    assert p.get_ratings("AAPL")["data"] == {"target_high": 425.0, "recommendation": "buy", "number_of_analysts": 38.0}
    sec = p.get_securities("AAPL")
    assert sec["industry"] == "Consumer Electronics" and sec["sector"] == "Technology"


class _FredGateway(_Gateway):
    """FRED answers {date, <SERIES_ID>: value}, like OpenBB's fred_series."""

    def run(self, route, provider, **params):
        if route == "economy.fred_series":
            self.calls.append((route, provider, params))
            if route in self.failing:
                raise OpenBBGatewayError("[Error] -> 1 validations error(s)\n[Arg] symbol -> missing")
            return [{"date": date(2026, 11, 1), params["symbol"]: 2.9}]
        return super().run(route, provider, **params)


def test_fred_series_use_symbol_column_and_yoy_cpi() -> None:
    gw = _FredGateway()
    items = _provider(gw, credentials={"fred_api_key": "k"}).get_macro_series()
    fred = {c[2]["symbol"]: c[2] for c in gw.calls if c[0] == "economy.fred_series"}
    assert fred["CPIAUCSL"]["transform"] == "pc1" and "transform" not in fred["DGS10"]
    assert "DGS3MO" in fred and "DFF" in fred
    assert all("start_date" in p for p in fred.values())
    cpi = _latest(items, "CPI")
    assert cpi["value"] == 2.9 and cpi["source"] == "openbb:fred"
    # No keyless call when FRED answers.
    assert not any(c[1] in ("oecd", "federal_reserve") for c in gw.calls)


def test_fred_failure_falls_back_to_keyless() -> None:
    gw = _FredGateway(failing={"economy.fred_series"})
    items = _provider(gw, credentials={"fred_api_key": "k"}).get_macro_series()
    assert _latest(items, "DGS10")["source"] == "openbb:federal_reserve"


def test_fx_rates_come_from_the_configured_vendor() -> None:
    gw = _Gateway()
    provider = OpenBBProvider(client=object(), clock=lambda: _NOW, fx_provider="fmp")
    provider._gateway = gw
    provider.get_macro_series()
    assert {call[1] for call in gw.calls if call[0] == "currency.price.historical"} == {"fmp"}


def test_macro_series_missing_from_the_basket_are_marked_stale(tmp_path) -> None:
    db = OfficeDB(tmp_path / "office.db")
    gateway = _Gateway()
    cache = DataCache(db, {"macro_series": _provider(gateway).get_macro_series}, clock=lambda: _NOW)

    def stale(series_id: str) -> bool:
        return cache.get("macro_series", series_id).stale

    cache.get("macro_series")
    assert not stale("FX_EURUSD")

    gateway.failing = {"currency.price.historical", "economy.cpi"}
    cache.get("macro_series", force=True)
    assert stale("FX_EURUSD") and stale("CPI")
    assert not stale("DGS10")

    gateway.failing = set()
    cache.get("macro_series", force=True)
    assert not stale("FX_EURUSD") and not stale("CPI")
    db.close()
