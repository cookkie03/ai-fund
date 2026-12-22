"""RSS download against a real local server: redirects to internal addresses, size and time limits."""

import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from data.providers import rss_news
from data.providers.rss_news import RSSNewsProvider

FEED = b"<rss><channel><item><title>T</title><link>https://example.com/1</link></item></channel></rss>"


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        server = self.server
        server.hits.append(self.path)
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", server.location)
            self.end_headers()
            return
        self.send_response(200)
        self.end_headers()
        try:
            if self.path == "/endless":
                while not server.done.is_set():
                    self.wfile.write(b"x" * 1000)
                    server.sent += 1000
            elif self.path == "/slow":
                while not server.done.wait(0.05):
                    self.wfile.write(b"x")
            else:
                self.wfile.write(FEED)
        except OSError:
            pass  # the client hung up, as it should

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    srv.daemon_threads = True
    srv.hits, srv.sent, srv.done, srv.location = [], 0, threading.Event(), ""
    srv.base = f"http://127.0.0.1:{srv.server_port}"
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    # A server that never ends must fail the test, not hang it.
    failsafe = threading.Timer(3, srv.done.set)
    failsafe.start()
    yield srv
    failsafe.cancel()
    srv.done.set()
    srv.shutdown()
    srv.server_close()


@pytest.mark.parametrize(
    "location",
    [
        "{base}/feed",
        "http://localhost:1/feed",
        "http://[::1]:1/feed",
        "http://10.0.0.1:1/feed",
        "http://192.168.1.1:1/feed",
        "http://169.254.169.254:1/latest/meta-data",
        "file:///etc/passwd",
    ],
)
def test_redirect_to_an_internal_address_is_refused(server, location) -> None:
    server.location = location.format(base=server.base)
    with pytest.raises(ValueError, match="redirect"):
        RSSNewsProvider(f"{server.base}/redirect", "Feed", timeout=1).fetch_news()
    assert server.hits == ["/redirect"]


def test_redirect_to_a_public_address_is_followed(server, monkeypatch) -> None:
    server.location = f"{server.base}/feed"
    monkeypatch.setattr(rss_news, "_is_public", lambda host: True)
    assert len(RSSNewsProvider(f"{server.base}/redirect", "Feed").fetch_news()) == 1


def test_endless_redirects_stop(server, monkeypatch) -> None:
    server.location = f"{server.base}/redirect"
    monkeypatch.setattr(rss_news, "_is_public", lambda host: True)
    with pytest.raises(ValueError, match="redirect"):
        RSSNewsProvider(f"{server.base}/redirect", "Feed").fetch_news()


def test_oversized_feed_stops_while_downloading(server) -> None:
    with pytest.raises(ValueError, match="maximum size"):
        RSSNewsProvider(f"{server.base}/endless", "Feed", max_size_bytes=10_000).fetch_news()
    assert not server.done.is_set()  # stopped by the limit, not by the end of the feed


def test_slow_feed_stops_at_the_total_timeout(server) -> None:
    started = time.monotonic()
    with pytest.raises(TimeoutError):
        RSSNewsProvider(f"{server.base}/slow", "Feed", timeout=0.5).fetch_news()
    assert time.monotonic() - started < 2


def test_configured_local_feed_still_works(server) -> None:
    items = RSSNewsProvider(f"{server.base}/feed", "Feed").fetch_news()
    assert [i.headline for i in items] == ["T"]
