"""Normalize Alpaca news without inferring sentiment from headlines."""

import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from alpaca.data.requests import NewsRequest

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class NewsItem:
    headline: str
    source: str
    url: str
    published_at: datetime
    symbols: tuple[str, ...] = ()


class AlpacaNewsProvider:
    def __init__(self, client):
        self._client = client

    @staticmethod
    def _symbols(symbol: str | Sequence[str]) -> list[str]:
        if isinstance(symbol, str):
            parts = symbol.split(",")
        else:
            parts = list(symbol)
        cleaned = [s.strip().upper() for s in parts if s and s.strip()]
        return list(dict.fromkeys(cleaned))

    def get_news(
        self,
        symbol: str | Sequence[str],
        start: datetime,
        end: datetime,
        limit: int = 200,
    ) -> tuple[NewsItem, ...]:
        symbols = self._symbols(symbol)
        if (
            not symbols
            or start.utcoffset() is None
            or end.utcoffset() is None
            or start >= end
        ):
            raise ValueError("news query requires a symbol and ordered timezone-aware bounds")

        all_news: list[NewsItem] = []
        page_token = None
        while len(all_news) < limit:
            req_limit = min(50, limit - len(all_news))
            try:
                req = NewsRequest(
                    symbols=",".join(symbols),
                    start=start,
                    end=end,
                    limit=req_limit,
                    page_token=page_token,
                )
            except TypeError:
                req = NewsRequest(symbols=",".join(symbols), start=start, end=end, limit=req_limit)

            try:
                response = self._client.get_news(req)
            except Exception as err:
                logger.warning("Alpaca news request failed: %s", err)
                break

            news_batch = (
                response.data.get("news", [])
                if hasattr(response, "data")
                else getattr(response, "news", [])
            )
            if not news_batch:
                break

            for item in news_batch:
                item_symbols = tuple(
                    str(name).upper() for name in getattr(item, "symbols", []) or []
                )
                if (
                    item.url
                    and item.headline
                    and item.source
                    and item.created_at.utcoffset() is not None
                    and any(name in item_symbols for name in symbols)
                    and start <= item.created_at < end
                ):
                    all_news.append(
                        NewsItem(
                            item.headline,
                            item.source,
                            item.url,
                            item.created_at,
                            item_symbols,
                        )
                    )

            page_token = getattr(response, "next_page_token", None) or (
                response.data.get("next_page_token")
                if hasattr(response, "data")
                else None
            )
            if not page_token:
                break

        return tuple(all_news)
