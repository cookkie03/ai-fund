"""GET /v1/read/broker_orders: the broker's own order history, legs flattened, office orders marked."""

from datetime import UTC, datetime
from decimal import Decimal
from types import SimpleNamespace

from brokers.models import Order
from runtime.queries import ReadModel
from storage.office_db import OfficeDB


def _order(oid, client, side, otype, status, legs=()):
    return Order(
        id=oid, client_order_id=client, symbol="AAPL", asset_class="us_equity", side=side,
        order_type=otype, status=status, quantity=Decimal("26"), notional=None,
        filled_quantity=Decimal("26") if status == "filled" else Decimal("0"),
        limit_price=Decimal("350.04") if otype == "limit" else None,
        stop_price=Decimal("338.51") if otype == "stop" else None,
        average_fill_price=Decimal("350.03") if status == "filled" else None,
        submitted_at=datetime(2026, 12, 1, 15, tzinfo=UTC), filled_at=None, legs=tuple(legs),
    )


class _Reader:
    def __init__(self, orders):
        self.orders = orders
        self.queries = []

    def get_orders(self, query=None):
        self.queries.append(query)
        return self.orders


def test_broker_orders_flatten_legs_and_mark_office_orders(tmp_path) -> None:
    db = OfficeDB(tmp_path / "x.db")
    try:
        db.connection.execute(
            "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, created_ts) "
            "VALUES ('AAPL', 'buy', '{}', 'h', 'auto', 'ord-ours', 'submitted', '2026-12-01T15:00:00Z')"
        )
        db.connection.commit()
        reader = _Reader([
            _order("1", "ord-ours", "buy", "limit", "filled", legs=[_order("2", "leg-stop", "sell", "stop", "canceled")]),
            _order("3", "web-123", "buy", "market", "filled"),
        ])
        # The order broker has no history: the reader is used instead.
        office = SimpleNamespace(order_flow=SimpleNamespace(broker=object()), broker_reader=reader, db=db)
        rows = ReadModel(tmp_path / "x.db", runtime=SimpleNamespace(office=office)).broker_orders(limit=10)
        assert [r["id"] for r in rows] == ["1", "2", "3"]
        assert rows[0]["ours"] and not rows[2]["ours"]
        assert rows[1]["parent_id"] == "1" and rows[1]["stop_price"] == 338.51
        assert rows[0]["avg_fill_price"] == 350.03 and rows[0]["qty"] == 26.0
        assert reader.queries[0].status == "all" and reader.queries[0].limit == 10
    finally:
        db.close()
