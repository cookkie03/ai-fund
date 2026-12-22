"""Tests for the symbol resolver (data/symbols.py)."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest

from data.openbb_gateway import OpenBBGatewayError
from data.providers.openbb import OpenBBProvider
from data.symbols import SymbolResolver, symbol_variants
from storage.office_db import OfficeDB

_NOW = datetime(2026, 12, 7, 12, tzinfo=UTC)


# ---------------------------------------------------------------------------
# symbol_variants
# ---------------------------------------------------------------------------


def test_symbol_variants_dotted() -> None:
    assert symbol_variants("XYZ.A") == ["XYZ.A", "XYZ-A", "XYZ/A", "XYZ A", "XYZA"]


def test_symbol_variants_dashed() -> None:
    assert symbol_variants("BRK-B") == ["BRK-B", "BRK.B", "BRK/B", "BRK B", "BRKB"]


def test_symbol_variants_slashed() -> None:
    assert symbol_variants("BRK/B") == ["BRK/B", "BRK.B", "BRK-B", "BRK B", "BRKB"]


def test_symbol_variants_space() -> None:
    assert symbol_variants("XYZ A") == ["XYZ A", "XYZ.A", "XYZ-A", "XYZ/A", "XYZA"]


def test_symbol_variants_plain() -> None:
    assert symbol_variants("AAPL") == ["AAPL"]


def test_symbol_variants_lowercase_stripped() -> None:
    assert symbol_variants("  xyz.a  ") == ["XYZ.A", "XYZ-A", "XYZ/A", "XYZ A", "XYZA"]


def test_symbol_variants_no_duplicates() -> None:
    # A symbol like "A.B" with all separators producing distinct results.
    variants = symbol_variants("A.B")
    assert len(variants) == len(set(variants))
    assert variants[0] == "A.B"


# ---------------------------------------------------------------------------
# SymbolResolver in-memory
# ---------------------------------------------------------------------------


class _RecordingGateway:
    """Fake gateway that answers only the dashed spelling of a dotted symbol."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict]] = []

    def run(self, route, provider, **params):
        self.calls.append((route, provider, params))
        symbol = params.get("symbol", "")
        # Canonical dotted spelling returns nothing; only the dashed spelling works.
        if symbol == "XYZ.A":
            return []
        if route == "equity.price.historical":
            if symbol == "XYZ-A":
                return [{"symbol": symbol, "date": date(2026, 12, 7), "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}]
            raise OpenBBGatewayError(f"unknown symbol {symbol!r}")
        if symbol == "XYZ-A":
            return [{"symbol": symbol, "value": 1}]
        raise OpenBBGatewayError(f"unknown symbol {symbol!r}")


def _make_provider(gateway, resolver) -> OpenBBProvider:
    p = OpenBBProvider(
        client=object(),
        clock=lambda: _NOW,
        provider="yfinance",
        credentials={},
        symbol_resolver=resolver,
    )
    p._gateway = gateway
    return p


def test_resolver_learns_dashed_spelling_for_ohlcv() -> None:
    gw = _RecordingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    bars = prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(bars) == 1
    assert bars[0].symbol == "XYZ.A"  # canonical stored
    # First call tries variants: canonical (fails) then dashed (works) = 2 calls
    assert len(gw.calls) == 2
    assert gw.calls[0][2]["symbol"] == "XYZ.A"
    assert gw.calls[1][2]["symbol"] == "XYZ-A"

    # Second call: remembers dashed, exactly one gateway call
    gw.calls.clear()
    bars = prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(bars) == 1
    assert bars[0].symbol == "XYZ.A"
    assert len(gw.calls) == 1
    assert gw.calls[0][2]["symbol"] == "XYZ-A"


def test_resolver_learns_dashed_spelling_for_insider() -> None:
    gw = _RecordingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    rows = prov.get_insider("XYZ.A")
    assert len(rows) == 1
    assert rows[0]["symbol"] == "XYZ.A"  # canonical
    # canonical fails, dashed works = 2 calls
    assert len(gw.calls) == 2
    assert gw.calls[1][2]["symbol"] == "XYZ-A"


def test_resolver_learns_dashed_spelling_for_ratios() -> None:
    gw = _RecordingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    data = prov.get_ratios("XYZ.A")
    assert data["data"] == {"value": 1}
    # canonical fails, dashed works = 2 calls
    assert len(gw.calls) == 2
    assert gw.calls[1][2]["symbol"] == "XYZ-A"


def test_resolver_learns_dashed_spelling_for_securities() -> None:
    gw = _RecordingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    sec = prov.get_securities("XYZ.A")
    assert sec["symbol"] == "XYZ.A"  # canonical
    assert len(gw.calls) == 2
    assert gw.calls[1][2]["symbol"] == "XYZ-A"


# ---------------------------------------------------------------------------
# Persistence across resolver instances
# ---------------------------------------------------------------------------


def test_learned_map_survives_new_resolver_on_same_db(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    conn = db.connection

    gw = _RecordingGateway()
    resolver1 = SymbolResolver(conn=conn, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver1)
    prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    # dashed is learned
    assert resolver1._map["yfinance"]["XYZ.A"] == "XYZ-A"

    # New resolver instance on same DB loads the map
    resolver2 = SymbolResolver(conn=conn, clock=lambda: _NOW)
    assert resolver2._map["yfinance"]["XYZ.A"] == "XYZ-A"
    # resolve returns remembered spelling first
    spellings = resolver2.resolve("yfinance", "XYZ.A")
    assert spellings[0] == "XYZ-A"


# ---------------------------------------------------------------------------
# No spelling works: 24h backoff
# ---------------------------------------------------------------------------


class _AlwaysFailingGateway:
    """Gateway that raises for every symbol."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict]] = []

    def run(self, route, provider, **params):
        self.calls.append((route, provider, params))
        raise OpenBBGatewayError("not found")


def test_no_spelling_works_ohlcv_raises() -> None:
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    with pytest.raises(RuntimeError, match="OpenBB OHLCV unavailable"):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    # All variants tried (canonical + 4 rewrites = 5 calls)
    assert len(gw.calls) == 5


def test_no_spelling_works_insider_raises() -> None:
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    with pytest.raises(OpenBBGatewayError):
        prov.get_insider("XYZ.A")
    assert len(gw.calls) == 5


def test_no_spelling_works_within_24h_single_call() -> None:
    """Within 24h of a total failure, only the canonical spelling is tried (1 call)."""
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)

    # First call: all variants tried, failure recorded
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 5

    # Second call within 24h: only canonical tried = 1 call
    gw.calls.clear()
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 1
    assert gw.calls[0][2]["symbol"] == "XYZ.A"


def test_no_spelling_works_after_24h_retries_variants() -> None:
    """After 24h (clock advanced), variants are retried again."""
    now = _NOW
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: now)
    prov = _make_provider(gw, resolver)

    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 5

    # Within 24h: single call
    gw.calls.clear()
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 1

    # Advance clock beyond 24h
    now = _NOW + timedelta(hours=25)

    # Variants retried again
    gw.calls.clear()
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 5


def test_calls_during_backoff_do_not_extend_it() -> None:
    """Failed calls inside the window keep the original 24h deadline."""
    clock = {"now": _NOW}
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: clock["now"])
    prov = _make_provider(gw, resolver)

    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    clock["now"] = _NOW + timedelta(hours=12)
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))

    clock["now"] = _NOW + timedelta(hours=25)
    gw.calls.clear()
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ.A", _NOW, _NOW + timedelta(days=1))
    assert len(gw.calls) == 5


def test_plain_symbol_without_data_records_no_backoff() -> None:
    """A symbol with no separator has nothing to learn: no backoff entry."""
    gw = _AlwaysFailingGateway()
    resolver = SymbolResolver(conn=None, clock=lambda: _NOW)
    prov = _make_provider(gw, resolver)
    with pytest.raises(RuntimeError):
        prov.get_ohlcv_history("XYZ", _NOW, _NOW + timedelta(days=1))
    assert resolver._failure_cache == {}


# ---------------------------------------------------------------------------
# Guard: no hard-coded ticker symbols in resolver module
# ---------------------------------------------------------------------------


def test_resolver_module_has_no_hardcoded_ticker_symbols() -> None:
    """The resolver module must not contain hard-coded ticker-like symbols."""
    import data.symbols as symbols_mod

    source = Path(symbols_mod.__file__).read_text()
    import re

    pattern = re.compile(r"^[A-Z]{1,5}[./-][A-Z]$", re.MULTILINE)
    matches = pattern.findall(source)
    assert not matches, f"Found hard-coded ticker symbols in data/symbols.py: {matches}"


def test_openbb_provider_module_has_no_hardcoded_ticker_symbols() -> None:
    """OpenBB provider must not contain hard-coded ticker symbols for resolution."""
    import data.providers.openbb as prov_mod

    source = Path(prov_mod.__file__).read_text()
    import re

    # Sector ETFs in get_sector_performance are explicitly excluded from resolution.
    pattern = re.compile(r'"[A-Z]{1,5}[./-][A-Z]"')
    matches = pattern.findall(source)
    assert not matches, f"Found hard-coded ticker symbols in data/providers/openbb.py: {matches}"


def test_symbols_and_refresh_have_no_class_suffix_ticker_literals() -> None:
    """data/symbols.py and data/refresh.py must not hard-code class-suffix tickers.

    The issuer-sibling mechanism is data-driven: no per-ticker lists, and no
    string literal that looks like a real ticker with a class suffix. Docstring
    examples (e.g. in ``symbol_variants``) are explanatory prose, not data, so
    the guard matches tickers standing alone on a line (optionally quoted),
    consistent with the existing resolver guard.
    """
    import re

    pattern = re.compile(r'^[ \t]*["\']?[A-Z]{1,5}[./-][A-Z]["\']?[ \t,]*$')
    for module_name in ("data.symbols", "data.refresh"):
        mod = __import__(module_name, fromlist=["x"])
        source = Path(mod.__file__).read_text()
        matches = pattern.findall(source)
        assert not matches, (
            f"Found class-suffix ticker literals in {module_name}: {matches}"
        )
