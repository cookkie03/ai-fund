"""Alpaca news stream: the real SDK client against a local fake server, storage, gap and fallback polling."""

import asyncio
import queue
import threading
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import msgpack
import pytest
from websockets.legacy.server import serve

from bootstrap import build_test_office
from data.cache import DataCache
from data.market_data_setup import CacheMarketDataAdapter
from runtime.core import Runtime
from runtime.news_stream import AlpacaNewsStream
from storage.office_db import OfficeDB

NOW = datetime(2026, 12, 7, 16, 0, tzinfo=UTC)


def _article(url="https://example.com/1", symbols=("AAPL",)):
    return SimpleNamespace(
        headline="Apple launches a chip", summary="", source="benzinga", url=url,
        created_at=NOW, symbols=list(symbols),
    )


@pytest.fixture
def runtime(tmp_path):
    db = OfficeDB(tmp_path / "office.db")
    db.add_watchlist("AAPL", note="test")
    db.add_watchlist("GOOGL", note="test")
    db.add_news_source("alpaca", "Alpaca News")
    office = build_test_office(db=db)
    office.data_cache = DataCache(db, siblings=lambda t: ["GOOG"] if t == "GOOGL" else [])
    yield Runtime(office=office)
    db.close()


class _Provider:
    def __init__(self):
        self.windows, self.error = [], None

    def get_news(self, symbol, start, end):
        self.windows.append((start, end))
        if self.error:
            raise self.error
        return []


def _wait(condition, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.01)
    return False


def test_streamed_article_reaches_db_events_and_agents_once(runtime) -> None:
    runtime.news_job.ingest_streamed(_article())
    runtime.news_job.ingest_streamed(_article())  # Alpaca sends an update of the same article
    runtime.news_job.ingest_streamed(_article("https://example.com/2", ["TSLA"]))
    runtime.news_job.ingest_streamed(_article("https://example.com/3", ["GOOG"]))

    db = runtime.office.db
    rows = db.connection.execute("SELECT url, tickers_json FROM news ORDER BY url").fetchall()
    assert [tuple(r) for r in rows] == [
        ("https://example.com/1", '["AAPL"]'), ("https://example.com/3", '["GOOGL"]')
    ]
    agent_view = CacheMarketDataAdapter(runtime.office.data_cache).news("AAPL")
    assert [n["headline"] for n in agent_view] == ["Apple launches a chip"]
    assert any(e.type == "news.ingested" for e in runtime.event_log.since(0))


def test_disabled_source_ignores_the_stream(runtime) -> None:
    db = runtime.office.db
    db.set_news_source_enabled(db.list_news_sources()[0]["id"], 0)
    runtime.news_job.ingest_streamed(_article())
    assert db.connection.execute("SELECT COUNT(*) FROM news").fetchone()[0] == 0


def test_polling_stops_while_streaming_and_fills_the_gap_on_reconnect(runtime) -> None:
    provider = _Provider()
    job, job.news_provider = runtime.news_job, provider
    runtime.news_stream = SimpleNamespace(connected=True)

    job.run(NOW)  # before the stream was up something may have been published: one poll
    job.run(NOW + timedelta(minutes=15))
    assert len(provider.windows) == 1

    job.request_catch_up()
    later = NOW + timedelta(minutes=16)
    assert job.next_run(later) == later
    provider.error = RuntimeError("down")
    job.run(later)
    assert job.next_run(later) == later + timedelta(minutes=15)  # no busy loop on a failing vendor
    provider.error = None
    job.run(later + timedelta(minutes=15))
    assert len(provider.windows) == 3

    runtime.news_stream.connected = False  # stream down: polling goes on
    job.run(later + timedelta(minutes=30))
    assert len(provider.windows) == 4


def test_poll_after_a_long_stop_restarts_from_the_last_success(runtime) -> None:
    provider = _Provider()
    job, job.news_provider = runtime.news_job, provider
    job.run(NOW)
    provider.error = RuntimeError("down")
    job.run(NOW + timedelta(days=2))  # a failure does not move the starting point
    provider.error = None
    job.run(NOW + timedelta(days=3))
    assert provider.windows[-1][0] == NOW
    job.run(NOW + timedelta(days=30))
    assert provider.windows[-1][0] == NOW + timedelta(days=23)


def test_sdk_client_connects_receives_and_reconnects() -> None:
    """The callbacks hook into SDK internals: this fails if an SDK upgrade changes them."""
    connections: list[str] = []
    stop = threading.Event()
    ready: queue.Queue = queue.Queue()

    async def fake_alpaca(ws):
        await ws.send(msgpack.packb([{"T": "success", "msg": "connected"}]))
        await ws.recv()
        await ws.send(msgpack.packb([{"T": "success", "msg": "authenticated"}]))
        subscription = msgpack.unpackb(await ws.recv())
        connections.append(subscription["news"])
        stamp = msgpack.Timestamp.from_datetime(NOW)
        await ws.send(msgpack.packb([{
            "T": "n", "id": len(connections), "headline": "h", "summary": "", "author": "",
            "content": "", "url": f"https://example.com/{len(connections)}", "source": "benzinga",
            "symbols": ["AAPL"], "created_at": stamp, "updated_at": stamp,
        }]))
        if len(connections) == 1:
            await asyncio.sleep(0.1)
            return  # drop the first connection
        await ws.wait_closed()

    async def server():
        async with serve(fake_alpaca, "127.0.0.1", 0) as srv:
            ready.put(srv.sockets[0].getsockname()[1])
            while not stop.is_set():
                await asyncio.sleep(0.02)

    thread = threading.Thread(target=lambda: asyncio.run(server()), daemon=True)
    thread.start()
    received, opened = [], []
    stream = AlpacaNewsStream("k", "s", on_news=received.append, on_connect=lambda: opened.append(1))
    stream._socket._endpoint = f"ws://127.0.0.1:{ready.get(timeout=5)}"
    stream._socket._reconnect_min_backoff = stream._socket._reconnect_max_backoff = 0.05
    stream.start()
    try:
        assert _wait(lambda: len(received) == 2)
        assert [a.url for a in received] == ["https://example.com/1", "https://example.com/2"]
        assert len(opened) == 2 and connections == [["*"], ["*"]]
        assert stream.connected
    finally:
        stream.stop()
        stop.set()
        thread.join(timeout=5)
    assert not stream.connected
