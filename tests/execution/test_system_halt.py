"""SystemHalt: halting with cancel_open never marks an order cancelled that the broker did not cancel."""

from pathlib import Path

from execution.system_halt import SystemHalt
from storage.office_db import OfficeDB


class _Broker:
    def __init__(self, failing: set[str]) -> None:
        self.failing = failing
        self.cancelled: list[str] = []

    def cancel(self, broker_order_id: str) -> None:
        if broker_order_id in self.failing:
            raise RuntimeError("broker unreachable")
        self.cancelled.append(broker_order_id)


def _open_order(db: OfficeDB, cid: str, broker_id: str) -> int:
    order_id = db.insert_order(
        ticker="AAPL", side="buy", draft={}, draft_hash=cid, approval_status="auto",
        client_order_id=cid, status="submitted",
    )
    db.update_order_status(order_id, status="submitted", broker_order_id=broker_id)
    return order_id


def test_failed_broker_cancel_keeps_the_order_open_and_reports_it(tmp_path: Path) -> None:
    db = OfficeDB(tmp_path / "office.db")
    try:
        ok_id = _open_order(db, "c-ok", "b-ok")
        failed_id = _open_order(db, "c-fail", "b-fail")
        broker = _Broker(failing={"b-fail"})

        SystemHalt(db, broker).halt(cancel_open=True)

        assert db.get_order(ok_id)["status"] == "cancelled"
        assert db.get_order(failed_id)["status"] == "submitted"
        events = [e["event"] for e in db.list_order_events(failed_id)]
        assert "cancel_failed" in events and "cancelled" not in events
        assert any(i["kind"] == "cancel_failed" and "c-fail" in i["text"] for i in db.list_inbox())
    finally:
        db.close()
