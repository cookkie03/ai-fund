"""NewsIngestionJob: pulls RSS and market news for watched and held tickers into the news table."""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any

from runtime.jobs import Job, get_last_run, record_job_run

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)


class NewsIngestionJob(Job):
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

    def next_run(self, now: datetime) -> datetime | None:
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        last = get_last_run(self.runtime, self.name)
        if last is None:
            return now_dt
        target = last + self.interval
        return target if target > now_dt else now_dt

    def run(self, now: datetime) -> None:
        record_job_run(self.runtime, self.name, now)
        db = self.runtime.office.db
        now_dt = now if now.tzinfo else now.replace(tzinfo=UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")

        self._ensure_default_source(db)

        tickers = self._get_watchlist_and_position_tickers()
        sources = [s for s in db.list_news_sources() if s.get("enabled")]
        if not tickers:
            return

        batches = [tickers[i:i + 50] for i in range(0, len(tickers), 50)]

        for src in sources:
            src_id = src["id"]
            provider = src["provider"]
            name = src["name"]
            try:
                if provider == "rss":
                    count = self._ingest_rss(src, now_dt)
                    errors: list[str] = []
                elif provider in ("alpaca", "openbb"):
                    count, errors = self._ingest_market(provider, src, batches, now_dt)
                else:
                    raise RuntimeError(f"Unknown news provider: {provider}")

                if errors:
                    db.update_news_source_status(src_id, "unavailable", errors[0][:200], now_iso)
                else:
                    db.update_news_source_status(src_id, "ok", None, now_iso)

                if count > 0 and self.runtime.event_log:
                    with db.transaction():
                        self.runtime.event_log.append(
                            "news.ingested",
                            f"source:{src_id}",
                            {"source_id": src_id, "count": count},
                            actor="scheduler",
                        )
            except Exception as exc:
                logger.warning("News source %s unavailable: %s", name, exc)
                db.update_news_source_status(src_id, "unavailable", str(exc)[:200], now_iso)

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
        db = self.runtime.office.db
        start = now - timedelta(hours=24)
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
                        db.insert_news(
                            headline=item["headline"],
                            summary=item["summary"],
                            full_text=item["full_text"],
                            url=item["url"],
                            source_id=src["id"],
                            source=item["source"],
                            provider=kind,
                            published_ts=item["published_ts"],
                            tickers=item["tickers"],
                        )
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
            published_ts = published.isoformat().replace("+00:00", "Z")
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

    def _get_watchlist_and_position_tickers(self) -> list[str]:
        """Get unique tickers from watchlist and open positions."""
        tickers: set[str] = set()
        db = self.runtime.office.db

        # Watchlist tickers
        try:
            for w in db.list_watchlist() or []:
                t = w.get("ticker") if isinstance(w, dict) else str(w)
                if t:
                    tickers.add(str(t).upper().strip())
        except Exception as err:
            logger.warning("Watchlist unreadable for news: %s", err)

        # Position tickers from trades table
        try:
            tickers.update(db.open_trade_tickers())
        except Exception as err:
            logger.warning("Open trades unreadable for news: %s", err)

        # Also check broker positions if available
        try:
            env = self.runtime.office.get_env()
            if hasattr(env, "broker_reader"):
                positions = env.broker_reader.get_positions()
                for p in positions or []:
                    sym = p.get("symbol") if isinstance(p, dict) else getattr(p, "symbol", None)
                    if sym:
                        tickers.add(str(sym).upper().strip())
        except Exception as err:
            logger.warning("Broker positions unreadable for news: %s", err)

        return sorted(tickers)
