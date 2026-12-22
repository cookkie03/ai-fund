"""NewsIngestionJob: pulls RSS and market news for watched and held tickers into the news table."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from data.refresh import NEWS_WINDOW, discover_tickers
from runtime.jobs import Job, get_last_run, record_job_run

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


# Every poll looks back at least this far: a ticker just added to the watchlist has no news yet.
_MIN_WINDOW = timedelta(hours=24)


class NewsIngestionJob(Job):
    """Stores the news of followed tickers.

    Alpaca articles arrive from the stream (``ingest_streamed``); while it is
    connected this job polls only the sources without a stream. When the
    stream (re)connects one poll fills the gap, and while it is down the
    polling of Alpaca goes on at the normal interval.
    """

    name = "news_ingestion"

    def __init__(
        self,
        runtime: Runtime,
        interval_minutes: float = 15.0,
        news_provider: Any | None = None,
    ) -> None:
        self.runtime = runtime
        self.interval = timedelta(minutes=interval_minutes)
        # Optional injection for tests and alternate providers.
        self.news_provider = news_provider
        self._run_now = False
        # True until a poll has covered the time before the stream connected.
        self._alpaca_gap = True

    def request_catch_up(self) -> None:
        """The stream has just connected: fetch now what was published while it was down."""
        self._alpaca_gap = True
        self._run_now = True
        self.runtime.scheduler.wake()

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        if last is None or self._run_now:
            return now_dt
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        self._run_now = False
        record_job_run(self.runtime, self.name, now)
        db = self.runtime.office.db
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")

        self._ensure_default_source(db)

        tickers = self._followed_tickers()
        sources = [s for s in db.list_news_sources() if s.get("enabled")]
        if not tickers:
            return

        batches = [tickers[i:i + 50] for i in range(0, len(tickers), 50)]

        for src in sources:
            src_id = src["id"]
            provider = src["provider"]
            name = src["name"]
            try:
                if provider == "alpaca" and self._streaming():
                    db.update_news_source_status(src_id, "ok", None, now_iso)
                    continue
                if provider == "rss":
                    count = self._ingest_rss(src, now_dt)
                    errors: list[str] = []
                elif provider in ("alpaca", "openbb"):
                    if provider == "alpaca":
                        # Cleared before fetching: a reconnection meanwhile sets it again.
                        self._alpaca_gap = False
                    count, errors = self._ingest_market(provider, src, batches, now_dt)
                else:
                    raise RuntimeError(f"Unknown news provider: {provider}")

                if errors:
                    self._mark_failed(src, errors[0])
                else:
                    db.update_news_source_status(src_id, "ok", None, now_iso)

                if count > 0:
                    self._announce(src_id, count)
            except Exception as exc:
                logger.warning("News source %s unavailable: %s", name, exc)
                self._mark_failed(src, str(exc))

    def _mark_failed(self, src: dict[str, Any], error: str) -> None:
        """Record the error; ``last_fetch_ts`` stays at the last success, where the next poll restarts."""
        if src["provider"] == "alpaca":
            self._alpaca_gap = True
        self.runtime.office.db.update_news_source_status(src["id"], "unavailable", error[:200])

    def _announce(self, source_id: int, count: int) -> None:
        with self.runtime.office.db.transaction():
            self.runtime.event_log.append(
                "news.ingested",
                f"source:{source_id}",
                {"source_id": source_id, "count": count},
                actor="scheduler",
            )

    def _streaming(self) -> bool:
        """True when the stream is connected and nothing older is missing."""
        stream = self.runtime.news_stream
        return stream is not None and stream.connected and not self._alpaca_gap

    def ingest_streamed(self, article: Any) -> None:
        """Store one article from the stream if it is about a followed ticker (or a sibling share class)."""
        office = self.runtime.office
        source = next(
            (s for s in office.db.list_news_sources() if s["provider"] == "alpaca" and s["enabled"]), None
        )
        if source is None or not article.url:
            return
        tagged = {str(s).upper() for s in article.symbols}
        siblings = office.data_cache.siblings if office.data_cache is not None else lambda ticker: []
        tickers = [t for t in self._followed_tickers() if tagged & {t, *siblings(t)}]
        if not tickers:
            return
        item = self._normalise_news(article, tickers, article.created_at)
        with office.db.transaction():
            self._store(source, "alpaca", {**item, "published_ts": _iso(article.created_at), "tickers": tickers})
            self._announce(source["id"], 1)

    def _store(self, src: dict[str, Any], provider: str, item: dict[str, Any]) -> None:
        self.runtime.office.db.insert_news(
            headline=item["headline"],
            summary=item["summary"],
            full_text=item["full_text"],
            url=item["url"],
            source_id=src["id"],
            source=item["source"],
            provider=provider,
            published_ts=item["published_ts"],
            tickers=item["tickers"],
        )

    def _ensure_default_source(self, db: Any) -> None:
        if db.list_news_sources():
            return
        try:
            db.add_news_source("alpaca", "Alpaca News", enabled=1)
        except Exception:
            logger.exception("Failed to seed default Alpaca News source")

    def _ingest_rss(self, src: dict[str, Any], now: datetime) -> int:
        from data.providers.rss_news import RSSNewsProvider

        db = self.runtime.office.db
        rss_prov = RSSNewsProvider(url=src["url"], name=src["name"])
        count = 0
        for item in rss_prov.fetch_news():
            extracted: list[str] = []
            for word in item.headline.split() + (item.summary.split() if item.summary else []):
                clean = word.strip(".,!?()[]{}\"':;").upper()
                if len(clean) >= 2 and clean.isupper() and clean.isalpha():
                    extracted.append(clean)
            db.insert_news(
                headline=item.headline,
                summary=item.summary,
                full_text=item.full_text,
                url=item.url,
                source_id=src["id"],
                source=src["name"],
                provider="rss",
                published_ts=item.published_at.isoformat(),
                tickers=list(dict.fromkeys(extracted))[:5],
            )
            count += 1
        return count

    def _ingest_market(
        self,
        kind: str,
        src: dict[str, Any],
        batches: list[list[str]],
        now: datetime,
    ) -> tuple[int, list[str]]:
        """Fetch and store market news for watchlist + positions, batched by 50."""
        start = now - _MIN_WINDOW
        if src["last_fetch_ts"]:  # after a long stop, restart from the last success (a week at most)
            last = datetime.fromisoformat(src["last_fetch_ts"].replace("Z", "+00:00"))
            start = max(now - NEWS_WINDOW, min(start, last))
        provider = self._provider_for(kind)
        if provider is None:
            raise RuntimeError(f"No {kind} news provider configured")

        count = 0
        errors: list[str] = []
        seen_urls: set[str] = set()

        for batch in batches:
            try:
                # OpenBB's news command takes one symbol at a time; Alpaca batches.
                requests = (
                    [[sym] for sym in batch] if kind == "openbb" else [batch]
                )
                for symbols in requests:
                    raw_items = self._call_news_provider(provider, symbols, start, now)
                    for raw in raw_items:
                        item = self._normalise_news(raw, symbols, now)
                        if not item["headline"] or not item["url"]:
                            continue
                        if item["url"] in seen_urls:
                            continue
                        seen_urls.add(item["url"])
                        self._store(src, kind, item)
                        count += 1
            except Exception as exc:
                logger.debug("%s news fetch failed for %s: %s", kind, batch, exc)
                errors.append(str(exc))
        return count, errors

    def _call_news_provider(
        self,
        provider: Any,
        symbols: list[str],
        start: datetime,
        end: datetime,
    ) -> Any:
        arg: Any = symbols[0] if len(symbols) == 1 else symbols
        if hasattr(provider, "get_news"):
            try:
                return provider.get_news(symbol=arg, start=start, end=end)
            except TypeError:
                try:
                    return provider.get_news(symbols=symbols, start=start, end=end)
                except TypeError:
                    out: list[Any] = []
                    for sym in symbols:
                        out.extend(provider.get_news(symbol=sym, start=start, end=end))
                    return out
        if callable(provider):
            try:
                return provider(arg, start=start, end=end)
            except TypeError:
                out = []
                for sym in symbols:
                    out.extend(provider(sym, start=start, end=end))
                return out
        raise TypeError(f"Object {provider!r} is not a news provider")

    def _normalise_news(
        self, raw: Any, symbols: list[str], now: datetime
    ) -> dict[str, Any]:
        batch = {s.upper() for s in symbols}
        if isinstance(raw, dict):
            item_symbols = raw.get("symbols") or raw.get("tickers") or []
            headline = raw.get("headline") or raw.get("title") or ""
            summary = raw.get("summary")
            full_text = raw.get("full_text")
            url = raw.get("url") or raw.get("link")
            source = raw.get("source") or "news"
            published = (
                raw.get("published_at")
                or raw.get("published_ts")
                or raw.get("created_at")
                or now
            )
        else:
            item_symbols = getattr(raw, "symbols", None) or getattr(raw, "tickers", None) or []
            headline = getattr(raw, "headline", None) or getattr(raw, "title", None) or ""
            summary = getattr(raw, "summary", None)
            full_text = getattr(raw, "full_text", None)
            url = getattr(raw, "url", None)
            source = getattr(raw, "source", None) or "news"
            published = getattr(raw, "published_at", None) or now

        if isinstance(item_symbols, str):
            item_symbols = [item_symbols]
        found = [str(s).upper() for s in item_symbols if str(s).strip()]
        tickers = [s for s in found if s in batch] or list(batch)

        if isinstance(published, datetime):
            published_ts = _iso(published)
        else:
            published_ts = str(published)

        return {
            "headline": str(headline).strip(),
            "summary": summary,
            "full_text": full_text,
            "url": str(url).strip() if url else "",
            "source": str(source),
            "published_ts": published_ts,
            "tickers": sorted(set(tickers)),
        }

    def _provider_for(self, kind: str) -> Any | None:
        if self.news_provider is not None:
            return self.news_provider

        office = self.runtime.office
        explicit = getattr(office, "news_provider", None)
        if explicit is not None:
            return explicit

        cache = getattr(office, "data_cache", None)
        providers = getattr(cache, "providers", None) if cache is not None else None
        if providers:
            configured = providers.get("news")
            if configured is not None:
                return configured

        try:
            market_data = office.get_env().market_data
        except Exception as err:
            logger.warning("Market data unavailable for news: %s", err)
            market_data = None
        if market_data is not None:
            configured = getattr(market_data, "get_news", None)
            if configured is not None:
                return configured
            inner = getattr(market_data, "cache", None)
            providers = getattr(inner, "providers", None) if inner is not None else None
            if providers and providers.get("news") is not None:
                return providers["news"]

        return self._build_provider(kind)

    def _build_provider(self, kind: str) -> Any | None:
        env = dict(getattr(self.runtime, "env", {}) or {})
        try:
            if kind == "alpaca":
                api_key = env.get("ALPACA_API_KEY", "")
                secret_key = env.get("ALPACA_SECRET_KEY", "")
                if not (api_key and secret_key):
                    return None
                from alpaca.data.historical.news import NewsClient

                from data.providers.alpaca_news import AlpacaNewsProvider

                return AlpacaNewsProvider(
                    NewsClient(api_key=api_key, secret_key=secret_key)
                )
            if kind == "openbb":
                from openbb import obb

                from data.openbb_gateway import openbb_credentials
                from data.providers.openbb import OpenBBProvider

                settings = getattr(self.runtime.office, "settings", None)
                vendor = "yfinance"
                data = getattr(settings, "data", None)
                vendor_cfg = getattr(data, "vendor", None)
                configured = getattr(vendor_cfg, "news", None)
                if configured and configured != "alpaca":
                    vendor = configured
                return OpenBBProvider(
                    client=obb,
                    provider=vendor,
                    credentials=openbb_credentials(env),
                )
        except Exception as exc:
            logger.debug("Cannot build %s news provider: %s", kind, exc)
        return None

    def _followed_tickers(self) -> list[str]:
        """Watchlist, positions of the latest snapshot and open trades, read from the DB."""
        db = self.runtime.office.db
        return sorted({*discover_tickers(db), *db.open_trade_tickers()})


def _iso(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")
