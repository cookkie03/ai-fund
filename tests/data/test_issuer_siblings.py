"""Tests for issuer sibling discovery and news provider adaptation.

Uses made-up symbols (never real tickers): synthetic classes sharing a CIK.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from data.issuer_siblings import IssuerSiblings
from data.refresh import adapt_news_provider
from storage.office_db import OfficeDB

_NOW = datetime(2026, 12, 7, 12, tzinfo=UTC)


def _sec_rows(*pairs: tuple[str, str]) -> list[dict[str, str]]:
    """Synthetic SEC issuer rows: list of {symbol, cik} sharing a CIK."""
    return [{"symbol": s, "cik": c} for s, c in pairs]


# ---------------------------------------------------------------------------
# IssuerSiblings.siblings
# ---------------------------------------------------------------------------


def test_siblings_dotted_returns_other_class_in_dotted_style() -> None:
    """Canonical XYZ.B (class B) with SEC classes XYZ-A/XYZ-B -> XYZ.A."""
    def loader() -> list[dict[str, str]]:
        return _sec_rows(("XYZ-A", "1"), ("XYZ-B", "1"))

    sib = IssuerSiblings(conn=None, clock=lambda: _NOW, loader=loader)
    assert sib.siblings("XYZ.B") == ["XYZ.A"]


def test_siblings_plain_returns_sibling_plain() -> None:
    """Plain canonical QQQX with sibling QQQY -> QQQY (as SEC writes it)."""
    def loader() -> list[dict[str, str]]:
        return _sec_rows(("QQQX", "2"), ("QQQY", "2"))

    sib = IssuerSiblings(conn=None, clock=lambda: _NOW, loader=loader)
    assert sib.siblings("QQQX") == ["QQQY"]


def test_siblings_no_cik_match_returns_empty() -> None:
    """A symbol whose CIK is not in the SEC map has no siblings."""
    def loader() -> list[dict[str, str]]:
        return _sec_rows(("ABC-A", "3"), ("ABC-B", "3"))

    sib = IssuerSiblings(conn=None, clock=lambda: _NOW, loader=loader)
    assert sib.siblings("XYZ") == []


def test_siblings_deterministic_sorted_and_capped() -> None:
    """Result is sorted and capped at 5 siblings."""
    def loader() -> list[dict[str, str]]:
        return _sec_rows(
            ("ZETA-A", "9"), ("YETA-A", "9"), ("XETA-A", "9"),
            ("WETA-A", "9"), ("VETA-A", "9"), ("UETA-A", "9"),
        )

    sib = IssuerSiblings(conn=None, clock=lambda: _NOW, loader=loader)
    result = sib.siblings("ZETA.B")
    assert result == sorted(result)
    assert len(result) <= 5


# ---------------------------------------------------------------------------
# Loader is called once, then the persisted map is reused
# ---------------------------------------------------------------------------


def test_loader_called_once_then_persisted_map_reused(tmp_path) -> None:
    calls = {"n": 0}

    def loader() -> list[dict[str, str]]:
        calls["n"] += 1
        return _sec_rows(("XYZ-A", "1"), ("XYZ-B", "1"))

    db = OfficeDB(tmp_path / "x.db")
    try:
        sib1 = IssuerSiblings(conn=db.connection, clock=lambda: _NOW, loader=loader)
        assert sib1.siblings("XYZ.B") == ["XYZ.A"]
        # Same instance: map memory, no more loader calls.
        assert sib1.siblings("XYZ.B") == ["XYZ.A"]
        assert calls["n"] == 1

        # New instance on same DB loads the persisted map; loader not called.
        sib2 = IssuerSiblings(conn=db.connection, clock=lambda: _NOW, loader=loader)
        assert sib2.siblings("XYZ.B") == ["XYZ.A"]
        assert calls["n"] == 1
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Loader failure: [] and no exception, backoff 6 h, then retry
# ---------------------------------------------------------------------------


def test_loader_failure_returns_empty_without_raising() -> None:
    clock = {"now": _NOW}
    fails = {"n": 0}

    def loader() -> list[dict[str, str]]:
        fails["n"] += 1
        raise RuntimeError("sec down")

    sib = IssuerSiblings(conn=None, clock=lambda: clock["now"], loader=loader)

    assert sib.siblings("NEW.B") == []
    assert fails["n"] == 1  # loader called once

    # Within 6 h: not retried.
    clock["now"] = _NOW + timedelta(hours=5)
    assert sib.siblings("NEW.B") == []
    assert fails["n"] == 1

    # After 6 h: retried.
    clock["now"] = _NOW + timedelta(hours=6, seconds=1)
    assert sib.siblings("NEW.B") == []
    assert fails["n"] == 2


# ---------------------------------------------------------------------------
# adapt_news_provider with siblings
# ---------------------------------------------------------------------------


class _MultiNewsProvider:
    """Fake provider accepting several symbols in one call (Alpaca-style)."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def get_news(self, symbol, start, end):
        self.calls.append(list(symbol))
        # Tag rows under a sibling symbol to prove canonical re-storage.
        return [{"headline": "h", "url": "u", "symbol": "SIB"}]


class _SingleNewsProvider:
    """Fake provider accepting one symbol (OpenBB-style)."""

    def __init__(self) -> None:
        self.calls: list[str] = []

    def get_news(self, symbol, start, end):
        # OpenBB-style: symbol.strip() on a list raises -> multi call fails.
        s = symbol.strip().upper()
        self.calls.append(s)
        if s == "SIB":
            return [{"headline": "h", "url": "u", "symbol": "SIB"}]
        return []


def test_adapt_news_multi_symbol_one_call_with_siblings() -> None:
    prov = _MultiNewsProvider()

    def siblings(sym: str) -> list[str]:
        return ["SIB"] if sym == "CANON" else []

    fetch = adapt_news_provider(prov, siblings=siblings)

    items = fetch("CANON", start=_NOW, end=_NOW + timedelta(days=1))

    assert prov.calls == [["CANON", "SIB"]]  # ONE call, canonical + siblings
    assert len(items) == 1
    assert items[0]["symbol"] == "CANON"  # stored under canonical


def test_adapt_news_single_symbol_canonical_first_then_sibling() -> None:
    prov = _SingleNewsProvider()

    def siblings(sym: str) -> list[str]:
        return ["SIB"] if sym == "CANON" else []

    fetch = adapt_news_provider(prov, siblings=siblings)

    items = fetch("CANON", start=_NOW, end=_NOW + timedelta(days=1))

    assert prov.calls == ["CANON", "SIB"]  # canonical first, then sibling
    assert len(items) == 1
    assert items[0]["symbol"] == "CANON"  # stored under canonical


def test_adapt_news_siblings_none_behaviour_unchanged() -> None:
    prov = _SingleNewsProvider()
    fetch = adapt_news_provider(prov)  # siblings=None

    items = fetch("CANON", start=_NOW, end=_NOW + timedelta(days=1))

    assert prov.calls == ["CANON"]
    assert items == []


def test_same_cik_other_root_is_not_a_sibling() -> None:
    """An issuer's unrelated product (other root, same CIK) is excluded."""
    rows = [
        {"symbol": "QRS", "cik": "42"},
        {"symbol": "QRS-PA", "cik": "42"},
        {"symbol": "ZZNB", "cik": "42"},
    ]
    sib = IssuerSiblings(conn=None, loader=lambda: rows)
    assert sib.siblings("QRS") == ["QRS-PA"]


# ---------------------------------------------------------------------------
# Batch requests (news ingestion job passes a list of symbols)
# ---------------------------------------------------------------------------


class _TaggedMultiNewsProvider:
    """Alpaca-style provider whose items carry a ``symbols`` list."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def get_news(self, symbol, start, end):
        self.calls.append(list(symbol))
        return [
            {"headline": "a", "url": "ua", "symbols": ["SIB"]},
            {"headline": "b", "url": "ub", "symbols": ["OTHER"]},
        ]


def test_adapt_news_batch_list_one_call_and_sibling_tagged_as_canonical() -> None:
    prov = _TaggedMultiNewsProvider()

    def siblings(sym: str) -> list[str]:
        return ["SIB"] if sym == "CANON" else []

    fetch = adapt_news_provider(prov, siblings=siblings)

    items = fetch(["canon", "OTHER"], start=_NOW, end=_NOW + timedelta(days=1))

    assert prov.calls == [["CANON", "OTHER", "SIB"]]
    assert items[0]["symbols"] == ["SIB", "CANON"]
    assert items[1]["symbols"] == ["OTHER"]


def test_adapt_news_batch_list_with_single_symbol_provider() -> None:
    prov = _SingleNewsProvider()

    def siblings(sym: str) -> list[str]:
        return ["SIB"] if sym == "CANON" else []

    fetch = adapt_news_provider(prov, siblings=siblings)

    items = fetch(["CANON"], start=_NOW, end=_NOW + timedelta(days=1))

    assert prov.calls == ["CANON", "SIB"]
    assert [i["symbol"] for i in items] == ["CANON"]


def test_news_ingestion_job_batches_through_sibling_adapter() -> None:
    """Regression: the ingestion job hands the adapter a list, which used to crash."""
    from runtime.news_job import NewsIngestionJob

    prov = _TaggedMultiNewsProvider()
    fetch = adapt_news_provider(prov, siblings=lambda s: [])
    job = NewsIngestionJob.__new__(NewsIngestionJob)

    items = job._call_news_provider(fetch, ["AAPL", "MSFT"], _NOW, _NOW + timedelta(hours=1))

    assert prov.calls == [["AAPL", "MSFT"]]
    assert len(items) == 2
