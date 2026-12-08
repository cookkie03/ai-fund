"""LLM provider availability state machine with exponential backoff probing.

Pure logic: no I/O, no DB, no network, no LLM. The clock and the random source
are injected so tests are deterministic.

State: ``available | unavailable`` with ``since``, ``reason``, ``attempts`` and
``next_probe_at``.

Backoff formula (documented here):

    delay(n) = min(base * factor ** n, cap)   with n = failed probes so far

Defaults: base=30s, factor=2, cap=1800s (30 min) ->
    30s, 1m, 2m, 4m, 8m, 16m, 30m, 30m, ...  forever.

A jitter of +/-10% is applied to every delay via an injectable random source.

Error kinds exposed in the reason (short, no secrets):

    - "quota"     402 / OpenRouter insufficient credits
    - "rate_limit" 429
    - "auth"       401 / 403
    - "server"     5xx
    - "network"    connection / timeout errors

A 400 (malformed request, our bug) is NOT a provider failure: it keeps today's
behaviour (Rimando).
"""

from __future__ import annotations

import logging
import random
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Callable

logger = logging.getLogger(__name__)

AVAILABLE = "available"
UNAVAILABLE = "unavailable"

# Backoff defaults (seconds).
DEFAULT_BASE_SECONDS = 30.0
DEFAULT_FACTOR = 2.0
DEFAULT_CAP_SECONDS = 1800.0
JITTER = 0.10  # +/-10%

# Kind -> short human reason (no secrets).
_KIND_REASON: dict[str, str] = {
    "quota": "quota exhausted",
    "rate_limit": "rate limited",
    "auth": "authentication failed",
    "server": "provider error",
    "network": "network error",
}

# HTTP status code -> kind.
_STATUS_KIND: dict[int, str] = {
    401: "auth",
    402: "quota",
    403: "auth",
    429: "rate_limit",
}


def http_status_kind(status: int | None) -> str | None:
    """Return the availability kind for an HTTP status, or None when the status
    is not a provider failure (e.g. 400 malformed request -> our bug, keep old
    behaviour; None / non-HTTP errors are not classified here)."""
    if status is None:
        return None
    if 500 <= status < 600:
        return "server"
    return _STATUS_KIND.get(status) if 400 < status < 600 else None


def _classify_http(status: int | None) -> str | None:
    return http_status_kind(status)


def _classify_network() -> str:
    return "network"


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt


@dataclass
class LlmAvailability:
    """Thread-safe LLM provider availability state machine."""

    clock: Callable[[], datetime] = field(default=_now_utc)
    random: Callable[[], float] = field(default=random.random)
    base_seconds: float = DEFAULT_BASE_SECONDS
    factor: float = DEFAULT_FACTOR
    cap_seconds: float = DEFAULT_CAP_SECONDS

    # ---- mutable state (guarded by the lock) ----
    state: str = field(default=AVAILABLE, init=False)
    since: datetime | None = field(default=None, init=False)
    reason: str = field(default="", init=False)
    attempts: int = field(default=0, init=False)
    next_probe_at: datetime | None = field(default=None, init=False)
    _lock: threading.RLock = field(default_factory=threading.RLock, init=False)

    # ------------------------------------------------------------------ queries

    def is_available(self) -> bool:
        with self._lock:
            return self.state == AVAILABLE

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "state": self.state,
                "since": self.since.isoformat() if self.since else None,
                "reason": self.reason,
                "attempts": self.attempts,
                "next_probe_at": self.next_probe_at.isoformat() if self.next_probe_at else None,
                "base_seconds": self.base_seconds,
                "factor": self.factor,
                "cap_seconds": self.cap_seconds,
            }

    def due_for_probe(self, now: datetime | None = None) -> bool:
        """True when a probe is due right now (provider unavailable and
        next_probe_at <= now). Always False when available."""
        now = _ensure_utc(now or self.clock())
        with self._lock:
            if self.state == AVAILABLE:
                return False
            return self.next_probe_at is not None and now >= self.next_probe_at

    # ------------------------------------------------------------------ transitions

    def report_failure(self, reason: str, kind: str, now: datetime | None = None) -> bool:
        """Record a failed probe / provider call.

        Returns True when the state transitioned to unavailable (callers use this
        to emit exactly one event + inbox entry per transition).
        """
        now = _ensure_utc(now or self.clock())
        with self._lock:
            if self.state == UNAVAILABLE:
                # Already unavailable: just count another failed attempt, no new
                # transition, no extra inbox entry.
                self.attempts += 1
                self.reason = reason or self.reason
                self._reschedule(now)
                return False

            # Transition available -> unavailable.
            self.state = UNAVAILABLE
            self.since = now
            self.reason = reason or _KIND_REASON.get(kind, "unavailable")
            self.attempts = 1
            self._reschedule(now)
            logger.warning("LLM provider unavailable: %s (kind=%s)", self.reason, kind)
            return True

    def report_success(self, now: datetime | None = None) -> bool:
        """Record a successful probe / provider call.

        Returns True when the state transitioned to available.
        """
        now = _ensure_utc(now or self.clock())
        with self._lock:
            if self.state == AVAILABLE:
                return False
            self.state = AVAILABLE
            self.since = now
            self.reason = ""
            self.attempts = 0
            self.next_probe_at = None
            logger.info("LLM provider available again")
            return True

    # ------------------------------------------------------------------ internals

    def _reschedule(self, now: datetime) -> None:
        """Set next_probe_at using the backoff formula + jitter."""
        n = self.attempts  # failed probes so far (already incremented)
        delay = min(self.base_seconds * (self.factor ** (n - 1)), self.cap_seconds)
        jitter = delay * JITTER * (2.0 * self.random() - 1.0)  # +/-10%
        self.next_probe_at = now + timedelta(seconds=delay + jitter)


def classify_backend_error(exc: BaseException) -> str | None:
    """Classify a backend exception into an availability kind, or None when it is
    NOT a provider failure (e.g. 400 malformed request -> keep old Rimando
    behaviour, or any non-BackendError).

    Kind is one of: "quota", "rate_limit", "auth", "server", "network".
    """
    from agents.backend import BackendError, NonTransientBackendError, TransientBackendError

    if not isinstance(exc, BackendError):
        return None

    status = getattr(exc, "status_code", None)
    kind = _classify_http(status)
    if kind is not None:
        return kind
    if isinstance(exc, TransientBackendError):
        # Transient without a clear status (network / retry-exhausted 5xx).
        return "network"
    # NonTransient without status we treat as a failure: e.g. 400 -> None above.
    return None
