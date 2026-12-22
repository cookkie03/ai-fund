"""Robust RSS/Atom feed parser using httpx and stdlib xml.etree.ElementTree."""

from __future__ import annotations

import ipaddress
import logging
import socket
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import UTC, datetime

import httpx

logger = logging.getLogger(__name__)

MAX_REDIRECTS = 5


@dataclass(frozen=True)
class RSSItem:
    headline: str
    summary: str | None
    url: str
    published_at: datetime
    source: str
    image_url: str | None = None
    full_text: str | None = None


class RSSNewsProvider:
    def __init__(self, url: str, name: str, timeout: float = 10.0, max_size_bytes: int = 2 * 1024 * 1024) -> None:
        self.url = url
        self.name = name
        self.timeout = timeout
        self.max_size_bytes = max_size_bytes

    def fetch_news(self) -> tuple[RSSItem, ...]:
        if not self.url.startswith(("http://", "https://")):
            raise ValueError(f"Invalid RSS URL scheme: {self.url}")

        try:
            content = self._download()
        except Exception as exc:
            logger.error("Failed to fetch RSS feed %s (%s): %s", self.name, self.url, exc)
            raise

        items: list[RSSItem] = []
        try:
            root = ET.fromstring(content)
        except Exception as exc:
            logger.error("Failed to parse XML for feed %s: %s", self.name, exc)
            raise ValueError(f"Invalid XML: {exc}") from exc

        # Check RSS 2.0 (<rss><channel><item>...</item></channel></rss>)
        channel = root.find("channel")
        if channel is not None:
            for node in channel.findall("item"):
                title = node.findtext("title")
                link = node.findtext("link")
                desc = node.findtext("description")
                pub_date_str = node.findtext("pubDate")

                # Try parsing pubDate
                pub_at = datetime.now(UTC)
                if pub_date_str:
                    try:
                        from email.utils import parsedate_to_datetime
                        dt = parsedate_to_datetime(pub_date_str)
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=UTC)
                        pub_at = dt.astimezone(UTC)
                    except (ValueError, TypeError) as err:
                        logger.debug("RSS item date unparseable: %s", err)

                if title and link:
                    items.append(
                        RSSItem(
                            headline=title.strip(),
                            summary=desc.strip() if desc else None,
                            url=link.strip(),
                            published_at=pub_at,
                            source=self.name,
                        )
                    )
        else:
            # Check Atom feed (<feed><entry>...</entry></feed>)
            # Handle default namespace if present
            ns = {"atom": "http://www.w3.org/2005/Atom"}
            entries = root.findall("atom:entry", ns) or root.findall("entry")
            for node in entries:
                title = node.findtext("atom:title", namespaces=ns) or node.findtext("title")
                # Not `or`: an XML element without children counts as false, and <link href="..."/> has none.
                link_node = node.find("atom:link", namespaces=ns)
                if link_node is None:
                    link_node = node.find("link")
                link = link_node.get("href") if link_node is not None else node.findtext("link")
                summary = node.findtext("atom:summary", namespaces=ns) or node.findtext("summary") or node.findtext("atom:content", namespaces=ns)
                updated_str = node.findtext("atom:updated", namespaces=ns) or node.findtext("updated") or node.findtext("atom:published", namespaces=ns)

                pub_at = datetime.now(UTC)
                if updated_str:
                    try:
                        dt = datetime.fromisoformat(updated_str.replace("Z", "+00:00"))
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=UTC)
                        pub_at = dt.astimezone(UTC)
                    except (ValueError, TypeError) as err:
                        logger.debug("RSS entry date unparseable: %s", err)

                if title and link:
                    items.append(
                        RSSItem(
                            headline=title.strip(),
                            summary=summary.strip() if summary else None,
                            url=link.strip(),
                            published_at=pub_at,
                            source=self.name,
                        )
                    )

        return tuple(items)

    def _download(self) -> bytes:
        """The feed body, following redirects one at a time to check where each one leads."""
        deadline = time.monotonic() + self.timeout
        url = httpx.URL(self.url)
        with httpx.Client(timeout=self.timeout) as client:
            for _ in range(MAX_REDIRECTS + 1):
                with client.stream("GET", url) as response:
                    if not response.has_redirect_location:
                        response.raise_for_status()
                        return self._read_body(response, deadline)
                    url = url.join(response.headers["location"])
                # The user chose the first address, which may be on the local network. A redirect is
                # chosen by the remote site: it must not reach services that only we can see.
                if url.scheme not in ("http", "https") or not _is_public(url.host):
                    raise ValueError(f"Feed redirect to a non-public address refused: {url}")
        raise ValueError(f"Feed redirected more than {MAX_REDIRECTS} times")

    def _read_body(self, response: httpx.Response, deadline: float) -> bytes:
        """Read piece by piece, to stop at the size or time limit instead of after the whole download."""
        body = bytearray()
        for chunk in response.iter_bytes():
            body += chunk
            if len(body) > self.max_size_bytes:
                raise ValueError("Feed content exceeds maximum size limit")
            if time.monotonic() > deadline:
                raise TimeoutError(f"Feed not downloaded within {self.timeout:g}s")
        return bytes(body)


def _is_public(host: str) -> bool:
    """True when every address of the host is on the public internet (not loopback, private or link-local)."""
    addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    return all(ipaddress.ip_address(address).is_global for address in addresses)
