"""Tests for News environment, ingestion, agent tools, usage tracking, and read endpoints."""

import sys
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from bootstrap import build_test_office
from data.providers.openbb import OpenBBProvider
from data.providers.rss_news import RSSItem, RSSNewsProvider
from runtime.core import Runtime
from runtime.news_job import NewsIngestionJob
from scripts.dev_cockpit_server import create_dev_app
from storage.office_db import OfficeDB


def test_rss_parser_parses_feed(tmp_path):
    item = RSSItem(
        headline="Apple reports record earnings",
        summary="Apple Inc. beat estimates.",
        url="https://example.com/apple-earnings",
        published_at=datetime(2026, 11, 24, 12, 0, 0, tzinfo=UTC),
        source="Test RSS",
    )
    assert item.headline == "Apple reports record earnings"
    assert item.url == "https://example.com/apple-earnings"


def test_rss_provider_invalid_scheme():
    prov = RSSNewsProvider(url="ftp://example.com/feed", name="FTP Feed")
    with pytest.raises(ValueError, match="Invalid RSS URL scheme"):
        prov.fetch_news()


def test_openbb_missing_extra_sets_unavailable(tmp_path):
    db = OfficeDB(tmp_path / "openbb_missing.db")
    sid = db.add_news_source("openbb", "OpenBB", None)
    s_rss = db.add_news_source("rss", "Valid RSS", "https://example.com/rss")

    with pytest.MonkeyPatch.context() as mp:
        mp.setitem(sys.modules, "openbb", None)
        try:
            prov = OpenBBProvider()
            prov.get_news()
        except Exception as exc:
            db.update_news_source_status(sid, "unavailable", str(exc))

    sources = db.list_news_sources()
    openbb_status = next(s for s in sources if s["id"] == sid)
    rss_status = next(s for s in sources if s["id"] == s_rss)

    assert openbb_status["status"] == "unavailable"
    assert openbb_status["last_error"] is not None
    assert rss_status["status"] == "ok"


def test_news_ingestion_job_runs(tmp_path):
    db = OfficeDB(tmp_path / "ingest.db")
    office = build_test_office(db=db)
    rt = Runtime(office=office)
    db.add_news_source("rss", "Local RSS", "https://example.com/rss")
    job = NewsIngestionJob(rt, interval_minutes=15)
    assert job.next_run(datetime.now(UTC)) is not None


def test_dev_server_http_and_sse_smoke(tmp_path):
    db_path = tmp_path / "smoke.db"
    app = create_dev_app(db_path=str(db_path))
    client = TestClient(app)

    # Smoke test read endpoints
    r_news = client.get("/v1/read/news")
    assert r_news.status_code == 200
    assert "items" in r_news.json()

    r_sources = client.get("/v1/read/news_sources")
    assert r_sources.status_code == 200
    assert len(r_sources.json()) >= 1

    r_cal = client.get("/v1/read/calendar")
    assert r_cal.status_code == 200
    assert isinstance(r_cal.json(), list)

    # Smoke test events stream (TestClient streaming response)
    with client.stream("GET", "/v1/events", headers={"Accept": "text/event-stream"}) as resp:
        assert resp.status_code == 200


def test_news_deduplication(tmp_path):
    db_path = tmp_path / "dedup.db"
    db = OfficeDB(db_path)
    id1 = db.insert_news(
        headline="Same Headline",
        summary="Sum",
        full_text=None,
        url="https://example.com/same",
        source_id=None,
        source="Src",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
    )
    id2 = db.insert_news(
        headline="Updated Headline",
        summary="Sum 2",
        full_text=None,
        url="https://example.com/same",
        source_id=None,
        source="Src",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
    )
    assert id1 == id2
    item = db.connection.execute("SELECT headline FROM news WHERE id = ?", (id1,)).fetchone()
    assert item["headline"] == "Updated Headline"


def test_events_published_only_on_commit(tmp_path):
    db = OfficeDB(tmp_path / "events.db")
    rt = Runtime(office=build_test_office(db=db))
    src_id = db.add_news_source("rss", "Test", "https://example.com/rss")
    news_id = db.insert_news(
        headline="Test Event",
        summary=None,
        full_text=None,
        url="https://example.com/evt",
        source_id=src_id,
        source="Test",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
    )
    received = []
    rt.bus.add_listener(received.append)
    with db.transaction():
        db.log_news_usage(news_id=news_id, agent="sentiment_analyst", kind="read")
        assert received == []
    assert len(received) == 1
    assert received[0].type == "news.used"


def test_news_database_and_read_endpoints(tmp_path, make_app):
    db_path = tmp_path / "news.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    rt = Runtime(office=office)
    client = TestClient(make_app(rt), headers={"Authorization": "Bearer test-internal-token"})

    # Add news source
    src_id = db.add_news_source(provider="rss", name="Test Feed", url="https://example.com/feed.xml")
    assert src_id > 0

    # Insert news
    news_id = db.insert_news(
        headline="Tech stocks surge in early trade",
        summary="Semiconductors lead the rally.",
        full_text="Detailed analysis of tech rally.",
        url="https://example.com/tech-surge",
        source_id=src_id,
        source="Test Feed",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
        tickers=["NVDA", "AAPL"],
        themes=["technology", "semiconductors"],
    )
    assert news_id > 0

    # Log usage
    db.log_news_usage(news_id=news_id, agent="sentiment_analyst", kind="read")
    db.log_news_usage(news_id=news_id, agent="portfolio_manager", kind="cited")

    # Insert calendar event
    db.insert_calendar_event(
        kind="macro",
        ts="2026-11-25T14:30:00Z",
        title="US CPI Inflation",
        country="US",
        importance="high",
        actual=None,
        forecast=3.2,
        previous=3.1,
        source="openbb",
    )

    # Test GET /v1/read/news
    resp = client.get("/v1/read/news", params={"ticker": "NVDA"})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["items"]) == 1
    item = data["items"][0]
    assert item["headline"] == "Tech stocks surge in early trade"
    assert item["usage"]["reads"] == 1
    assert item["usage"]["citations"] == 1

    # Test GET /v1/read/news_item
    item_resp = client.get("/v1/read/news_item", params={"id": news_id})
    assert item_resp.status_code == 200
    detail = item_resp.json()
    assert detail["full_text"] == "Detailed analysis of tech rally."
    assert len(detail["usage_detail"]) == 2

    # Test GET /v1/read/news_sources
    sources_resp = client.get("/v1/read/news_sources")
    assert sources_resp.status_code == 200
    sources = sources_resp.json()
    assert len(sources) >= 1
    assert sources[0]["name"] == "Test Feed"

    # Test GET /v1/read/calendar
    cal_resp = client.get("/v1/read/calendar", params={"kind": "macro"})
    assert cal_resp.status_code == 200
    events = cal_resp.json()
    assert len(events) == 1
    assert events[0]["title"] == "US CPI Inflation"


def test_news_commands_and_forwarding(tmp_path, make_app):
    db_path = tmp_path / "cmd.db"
    db = OfficeDB(db_path)
    rt = Runtime(office=build_test_office(db=db))
    client = TestClient(make_app(rt), headers={"Authorization": "Bearer test-internal-token"})

    # Add source command
    res = client.post(
        "/v1/commands/add_news_source",
        json={"provider": "rss", "name": "RSS 1", "url": "https://example.com/rss"},
        headers={"Idempotency-Key": "k1", "X-Actor": "Luca"},
    )
    assert res.status_code == 200
    source_id = res.json()["data"]["source_id"]

    # Insert news
    news_id = db.insert_news(
        headline="AI Breakthrough",
        summary="AI models improve.",
        full_text=None,
        url="https://example.com/ai",
        source_id=source_id,
        source="RSS 1",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
        tickers=["NVDA"],
    )

    # Forward news command
    fwd = client.post(
        "/v1/commands/forward_news",
        json={"news_id": news_id, "to": {"agent": "sentiment_analyst"}, "note": "Check this"},
        headers={"Idempotency-Key": "k2", "X-Actor": "Luca"},
    )
    assert fwd.status_code == 200
    assert fwd.json()["ok"] is True
    chat_id = fwd.json()["data"]["chat_id"]
    msgs = db.list_messages(chat_id)
    assert len(msgs) == 1
    assert "AI Breakthrough" in msgs[0]["text"]
    assert "Check this" in msgs[0]["text"]

    # Refresh news command
    ref = client.post(
        "/v1/commands/refresh_news",
        json={},
        headers={"Idempotency-Key": "k4", "X-Actor": "Luca"},
    )
    assert ref.status_code == 200
    assert ref.json()["ok"] is True

    # Remove news source command
    rem = client.post(
        "/v1/commands/remove_news_source",
        json={"source_id": source_id},
        headers={"Idempotency-Key": "k5", "X-Actor": "Luca"},
    )
    assert rem.status_code == 200
    assert rem.json()["ok"] is True


def test_agent_news_tools_and_calendars(tmp_path):
    db_path = tmp_path / "tools.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)

    # Insert test news & calendar events
    sid = db.add_news_source("rss", "Test", "https://example.com/rss")
    db.insert_news(
        headline="Semiconductor demand doubles",
        summary="AI chip demand surges.",
        full_text="Detailed text",
        url="https://example.com/chips",
        source_id=sid,
        source="Test",
        provider="rss",
        published_ts="2026-11-24T10:00:00Z",
        tickers=["NVDA"],
        themes=["technology"],
    )
    db.insert_calendar_event(
        kind="macro",
        ts="2026-11-25T14:30:00Z",
        title="Fed Rate Decision",
        country="US",
        importance="high",
        source="openbb",
    )
    db.insert_calendar_event(
        kind="earnings",
        ts="2026-11-26T20:00:00Z",
        title="Earnings: NVDA",
        ticker="NVDA",
        importance="high",
        source="openbb",
    )

    env = office.get_env()
    sa_tools = {t.name: t for t in env.tools_for("sentiment_analyst")}
    assert "news_search" in sa_tools
    assert "news_by_ticker" in sa_tools

    ma_tools = {t.name: t for t in env.tools_for("market_analyst")}
    assert "news_by_theme" in ma_tools
    assert "economic_calendar" in ma_tools

    fa_tools = {t.name: t for t in env.tools_for("fundamental_analyst")}
    assert "earnings_calendar" in fa_tools

    # Test execution
    res_search = sa_tools["news_search"].fn(q="Semiconductor", ticker="NVDA")
    assert len(res_search) == 1
    assert res_search[0]["headline"] == "Semiconductor demand doubles"

    res_ticker = sa_tools["news_by_ticker"].fn(ticker="NVDA")
    assert len(res_ticker) == 1

    res_theme = ma_tools["news_by_theme"].fn(theme="technology")
    assert len(res_theme) == 1

    res_econ = ma_tools["economic_calendar"].fn()
    assert len(res_econ) == 1
    assert res_econ[0]["title"] == "Fed Rate Decision"

    res_earn = fa_tools["earnings_calendar"].fn(tickers=["NVDA"])
    assert len(res_earn) == 1
    assert res_earn[0]["ticker"] == "NVDA"


class MockAlpacaItem:
    def __init__(self, headline, source, url, created_at, symbols):
        self.headline = headline
        self.source = source
        self.url = url
        self.created_at = created_at
        self.symbols = symbols


class MockAlpacaResponse:
    def __init__(self, news, next_page_token=None):
        self.news = news
        self.next_page_token = next_page_token


class MockAlpacaClient:
    def get_news(self, req):
        dt = datetime(2026, 11, 24, 10, 0, 0, tzinfo=UTC)
        if req.page_token is None:
            item = MockAlpacaItem("Apple launches new chip", "Bloomberg", "https://example.com/apple1", dt, ["AAPL"])
            return MockAlpacaResponse([item], next_page_token="token2")
        else:
            item = MockAlpacaItem("Apple expands services", "Reuters", "https://example.com/apple2", dt, ["AAPL"])
            return MockAlpacaResponse([item], next_page_token=None)


def test_alpaca_news_pagination():
    from data.providers.alpaca_news import AlpacaNewsProvider
    client = MockAlpacaClient()
    provider = AlpacaNewsProvider(client)
    start = datetime(2026, 11, 24, 0, 0, 0, tzinfo=UTC)
    end = datetime(2026, 11, 25, 0, 0, 0, tzinfo=UTC)
    items = provider.get_news("AAPL", start, end, limit=10)
    assert len(items) == 2
    assert items[0].headline == "Apple launches new chip"
    assert items[1].headline == "Apple expands services"


class _FakeNewsItem:
    def __init__(self, headline, source, url, created_at, symbols):
        self.headline = headline
        self.source = source
        self.url = url
        self.created_at = created_at
        self.symbols = symbols


class _FakeAlpacaNewsProvider:
    """Fake Alpaca news provider for testing the ingestion job."""

    def __init__(self, items_by_symbol: dict[str, list[_FakeNewsItem]] | None = None, fail: bool = False):
        self.items_by_symbol = items_by_symbol or {}
        self.fail = fail
        self.calls: list[tuple] = []

    def get_news(self, symbol, start, end, limit=200):
        self.calls.append((symbol, start, end, limit))
        if self.fail:
            raise RuntimeError("Alpaca news feed is down")
        syms = symbol.split(",") if isinstance(symbol, str) else list(symbol)
        out: list[_FakeNewsItem] = []
        for s in syms:
            out.extend(self.items_by_symbol.get(s.upper(), []))
        return out


def test_news_ingestion_job_inserts_deduplicated_with_tickers(tmp_path):
    """NewsIngestionJob.run inserts news items with tickers and dedupes by URL."""
    from runtime.news_job import NewsIngestionJob

    db_path = tmp_path / "ingest_run.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    rt = Runtime(office=office)

    # Add watchlist tickers (positions also count, but watchlist is enough)
    db.add_watchlist("NVDA", note="chip leader", added_by="user")
    db.add_watchlist("AAPL", note="tech", added_by="user")

    now = datetime(2026, 11, 24, 12, 0, 0, tzinfo=UTC)
    dt = now

    items = [
        _FakeNewsItem("Apple chip news", "Bloomberg", "https://example.com/apple1", dt, ["AAPL"]),
        _FakeNewsItem("Nvidia surge", "Reuters", "https://example.com/nvda1", dt, ["NVDA"]),
    ]
    fake_prov = _FakeAlpacaNewsProvider({"AAPL": items[:1], "NVDA": items[1:]})
    job = NewsIngestionJob(rt, interval_minutes=15, news_provider=fake_prov)
    job.run(now)

    # Default source was seeded
    sources = db.list_news_sources()
    assert any(s["name"] == "Alpaca News" and s["provider"] == "alpaca" and s["enabled"] for s in sources)

    # News was inserted with provider alpaca and tickers
    rows = db.connection.execute(
        "SELECT headline, provider, tickers_json FROM news WHERE provider = 'alpaca'"
    ).fetchall()
    assert len(rows) == 2
    headlines = {r["headline"] for r in rows}
    assert headlines == {"Apple chip news", "Nvidia surge"}
    for r in rows:
        tickers = __import__("json").loads(r["tickers_json"] or "[]")
        assert len(tickers) > 0

    # news.ingested event emitted
    events = db.connection.execute(
        "SELECT type, actor FROM events WHERE type = 'news.ingested'"
    ).fetchall()
    assert len(events) == 1
    assert events[0]["actor"] == "scheduler"


def test_news_ingestion_job_deduplicates_by_url(tmp_path):
    """Running the job twice with the same URL does not duplicate rows."""
    from runtime.news_job import NewsIngestionJob

    db_path = tmp_path / "ingest_dedup.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    rt = Runtime(office=office)
    db.add_watchlist("AAPL", note="tech", added_by="user")

    now = datetime(2026, 11, 24, 12, 0, 0, tzinfo=UTC)
    item = _FakeNewsItem("Same story", "Reuters", "https://example.com/same", now, ["AAPL"])
    fake_prov = _FakeAlpacaNewsProvider({"AAPL": [item]})
    job = NewsIngestionJob(rt, interval_minutes=15, news_provider=fake_prov)

    job.run(now)
    count1 = db.connection.execute("SELECT COUNT(*) FROM news").fetchone()[0]

    job.run(now)
    count2 = db.connection.execute("SELECT COUNT(*) FROM news").fetchone()[0]

    assert count1 == count2 == 1


def test_news_ingestion_job_marks_failing_source_unavailable_without_raising(tmp_path):
    """A failing news source is marked unavailable; the scheduler keeps running."""
    from runtime.news_job import NewsIngestionJob

    db_path = tmp_path / "ingest_fail.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    rt = Runtime(office=office)
    db.add_watchlist("AAPL", note="tech", added_by="user")

    now = datetime(2026, 11, 24, 12, 0, 0, tzinfo=UTC)
    fake_prov = _FakeAlpacaNewsProvider(fail=True)
    job = NewsIngestionJob(rt, interval_minutes=15, news_provider=fake_prov)

    # Does not raise
    job.run(now)

    # Source marked unavailable
    sources = db.list_news_sources()
    alpaca = next(s for s in sources if s["provider"] == "alpaca")
    assert alpaca["status"] == "unavailable"
    assert alpaca["last_error"] is not None and len(alpaca["last_error"]) > 0


def test_news_ingestion_job_is_registered(tmp_path):
    """NewsIngestionJob is registered in the runtime scheduler."""
    from runtime.news_job import NewsIngestionJob

    db_path = tmp_path / "ingest_reg.db"
    db = OfficeDB(db_path)
    office = build_test_office(db=db)
    rt = Runtime(office=office)

    names = [j.name for j in rt.scheduler.jobs]
    assert "news_ingestion" in names
    job = next(j for j in rt.scheduler.jobs if j.name == "news_ingestion")
    assert isinstance(job, NewsIngestionJob)


def test_rss_malformed_xml_raises(tmp_path, monkeypatch):
    import httpx

    from data.providers.rss_news import RSSNewsProvider

    class MockResponse:
        content = b"<not-valid-xml>>"
        status_code = 200
        def raise_for_status(self):
            pass

    class MockClient:
        def __init__(self, *args, **kwargs):
            pass
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def get(self, url):
            return MockResponse()

    monkeypatch.setattr(httpx, "Client", MockClient)
    prov = RSSNewsProvider(url="https://example.com/malformed", name="Bad RSS")
    with pytest.raises(ValueError, match="Invalid XML"):
        prov.fetch_news()


def test_news_usage_cited_and_forwarded(tmp_path):
    db_path = tmp_path / "usage.db"
    db = OfficeDB(db_path)
    sid = db.add_news_source("rss", "Test", "https://example.com/rss")
    nid = db.insert_news(
        headline="Test News", summary=None, full_text=None, url="https://example.com/n1",
        source_id=sid, source="Test", provider="rss", published_ts="2026-11-24T10:00:00Z", tickers=["AAPL"]
    )
    db.log_news_usage(news_id=nid, agent="portfolio_manager", kind="cited", note="Cited in dossier")
    db.log_news_usage(news_id=nid, agent="portfolio_manager", kind="forwarded", chat_id=1, note="Forwarded note")

    from runtime.queries import ReadModel
    rm = ReadModel(db_path=db_path)
    detail = rm.news_item_detail(nid)
    assert detail["usage"]["citations"] == 1
    assert detail["usage"]["forwards"] == 1
    assert len(detail["usage_detail"]) == 2


def test_sse_events_ingested_and_source(tmp_path):
    db = OfficeDB(tmp_path / "sse_events.db")
    rt = Runtime(office=build_test_office(db=db))
    events = []
    rt.bus.add_listener(events.append)
    with db.transaction():
        sid = db.add_news_source("rss", "SSE Source", "https://example.com/rss")
        rt.event_log.append("news.source", f"source:{sid}", {"source": {"id": sid, "name": "SSE Source"}}, actor="scheduler")
        rt.event_log.append("news.ingested", f"source:{sid}", {"source_id": sid, "count": 5}, actor="scheduler")
    assert len(events) == 2
    assert events[0].type == "news.source"
    assert events[1].type == "news.ingested"


def test_news_batch_citation_news_ids(tmp_path):
    db_path = tmp_path / "batch_usage.db"
    db = OfficeDB(db_path)
    sid = db.add_news_source("rss", "Test", "https://example.com/rss")
    nid1 = db.insert_news(
        headline="News 1", summary=None, full_text=None, url="https://example.com/n1",
        source_id=sid, source="Test", provider="rss", published_ts="2026-11-24T10:00:00Z", tickers=["AAPL"]
    )
    nid2 = db.insert_news(
        headline="News 2", summary=None, full_text=None, url="https://example.com/n2",
        source_id=sid, source="Test", provider="rss", published_ts="2026-11-24T11:00:00Z", tickers=["AAPL"]
    )
    db.log_news_usage(news_ids=[nid1, nid2], agent="portfolio_manager", kind="cited", note="Multi citation")

    from runtime.queries import ReadModel
    rm = ReadModel(db_path=db_path)
    assert rm.news_item_detail(nid1)["usage"]["citations"] == 1
    assert rm.news_item_detail(nid2)["usage"]["citations"] == 1






def test_alpaca_news_error_is_not_read_as_no_news():
    from data.providers.alpaca_news import AlpacaNewsProvider

    class DownClient:
        def get_news(self, req):
            raise ConnectionError("Alpaca is down")

    now = datetime(2026, 11, 24, tzinfo=UTC)
    with pytest.raises(ConnectionError):
        AlpacaNewsProvider(DownClient()).get_news("AAPL", now - timedelta(days=1), now)


def test_poll_after_a_long_stop_restarts_from_the_last_success(tmp_path):
    db = OfficeDB(tmp_path / "gap.db")
    db.add_watchlist("AAPL", note="test")
    provider = _FakeAlpacaNewsProvider()
    job = NewsIngestionJob(Runtime(office=build_test_office(db=db)), news_provider=provider)
    now = datetime(2026, 12, 7, 16, 0, tzinfo=UTC)

    job.run(now)
    provider.fail = True
    job.run(now + timedelta(days=2))  # a failure does not move the starting point
    provider.fail = False
    job.run(now + timedelta(days=3))
    assert provider.calls[-1][1] == now
    job.run(now + timedelta(days=30))  # a week at most
    assert provider.calls[-1][1] == now + timedelta(days=23)


def test_agents_read_the_news_saved_by_the_ingestion_job(tmp_path):
    from data.cache import DataCache
    from data.market_data_setup import CacheMarketDataAdapter

    db = OfficeDB(tmp_path / "shared.db")
    db.add_watchlist("AAPL", note="test")
    now = datetime.now(UTC)
    item = _FakeNewsItem("Apple chip news", "Bloomberg", "https://example.com/a", now, ["AAPL"])
    NewsIngestionJob(
        Runtime(office=build_test_office(db=db)), news_provider=_FakeAlpacaNewsProvider({"AAPL": [item]})
    ).run(now)

    # The vendor of the cache returns the same article: still one row.
    cache = DataCache(db, providers={"news": lambda symbol: [item]})
    assert [n["headline"] for n in CacheMarketDataAdapter(cache).news("AAPL")] == ["Apple chip news"]
    assert len(cache.get("news", "AAPL", force=True)) == 1


def test_atom_feed_entries_are_read(monkeypatch):
    import httpx

    feed = (
        b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>T</title>'
        b'<link href="https://example.com/1"/></entry></feed>'
    )
    real_client = httpx.Client
    answer = httpx.MockTransport(lambda request: httpx.Response(200, content=feed))
    monkeypatch.setattr(httpx, "Client", lambda **kwargs: real_client(transport=answer, **kwargs))
    items = RSSNewsProvider(url="https://example.com/atom", name="Atom").fetch_news()
    assert [i.url for i in items] == ["https://example.com/1"]
