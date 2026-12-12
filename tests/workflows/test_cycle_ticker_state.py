"""A corrupt ticker state is reported, not silently read as "no decision" / "no next check"."""

from pathlib import Path

from storage.office_db import OfficeDB
from workflows.cycle_decisions import CycleDecisionsMixin


class _Cycle(CycleDecisionsMixin):
    def __init__(self, db: OfficeDB, ticker: str) -> None:
        self.db = db
        self.ticker = ticker

    def get_now_iso(self) -> str:
        return "2026-12-12T10:00:00Z"


def test_corrupt_state_is_reported_once_and_read_as_empty(tmp_path: Path) -> None:
    db = OfficeDB(tmp_path / "office.db")
    try:
        db.set_ticker_state("AAPL", {"decision": {"status": "accepted"}}, updated_ts="2026-12-12T09:00:00Z")
        db.connection.execute("UPDATE ticker_state SET state_json = '{oops' WHERE UPPER(ticker) = 'AAPL'")
        cycle = _Cycle(db, "AAPL")

        assert cycle._pm_has_decided() is False
        assert cycle._ticker_state("AAPL") is None

        reports = [i for i in db.list_inbox() if i["kind"] == "ticker_state_corrupt"]
        assert len(reports) == 1 and "AAPL" in reports[0]["text"]
    finally:
        db.close()


def test_readable_state_is_returned(tmp_path: Path) -> None:
    db = OfficeDB(tmp_path / "office.db")
    try:
        db.set_ticker_state("AAPL", {"decision": {"status": "deferred"}}, updated_ts="2026-12-12T09:00:00Z")
        cycle = _Cycle(db, "AAPL")
        assert cycle._pm_has_decided() is True
        assert cycle._ticker_state("AAPL") == {"decision": {"status": "deferred"}}
    finally:
        db.close()
