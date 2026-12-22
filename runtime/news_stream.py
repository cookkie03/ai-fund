"""Alpaca news stream: articles arrive as they are published, over one connection that stays open."""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Callable
from typing import Any

from alpaca.data.live.news import NewsDataStream

logger = logging.getLogger(__name__)


class _NewsSocket(NewsDataStream):
    """The SDK stream, which reconnects by itself but does not say when: this adds the two callbacks."""

    def __init__(self, *args: Any, on_open: Callable[[], None], on_close: Callable[[], None], **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._on_open = on_open
        self._on_close = on_close

    async def _start_ws(self) -> None:
        await super()._start_ws()  # returns only after the login succeeded
        self._on_open()

    async def close(self) -> None:
        self._on_close()
        await super().close()


class AlpacaNewsStream:
    """Background thread that receives every Alpaca article; same start/stop/connected as the broker stream."""

    def __init__(
        self,
        api_key: str,
        secret_key: str,
        on_news: Callable[[Any], None],
        on_connect: Callable[[], None],
    ) -> None:
        self.on_news = on_news
        self.on_connect = on_connect
        self.connected = False
        self._stopping = False
        self._socket = _NewsSocket(
            api_key, secret_key, on_open=self._opened, on_close=self._closed
        )
        # "*" is every article: the tickers we follow change while the stream is open.
        self._socket.subscribe_news(self._handle, "*")
        self._thread = threading.Thread(target=self._run, daemon=True, name="alpaca-news-stream")

    def start(self) -> None:
        """Open the connection in the background."""
        self._thread.start()

    def stop(self) -> None:
        """Close the connection; articles still arriving are ignored."""
        self._stopping = True
        self.connected = False
        if not self._thread.is_alive():
            return
        try:
            self._socket.stop()
        except Exception as err:
            logger.warning("Stopping the news stream failed: %s", err)
        self._thread.join(timeout=2.0)

    def _run(self) -> None:
        try:
            self._socket.run()
        except Exception:
            logger.exception("News stream ended: news goes back to polling")
        finally:
            self.connected = False

    def _opened(self) -> None:
        self.connected = True
        self.on_connect()

    def _closed(self) -> None:
        self.connected = False

    async def _handle(self, article: Any) -> None:
        if self._stopping:
            return
        try:
            # In a thread: writing to the DB must not hold up the connection.
            await asyncio.to_thread(self.on_news, article)
        except Exception:
            logger.exception("Streamed article not stored: %s", getattr(article, "url", None))
