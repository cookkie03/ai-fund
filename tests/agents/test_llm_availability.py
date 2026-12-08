"""Tests for the LLM provider availability state machine (agents/llm_availability.py)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from agents.backend import NonTransientBackendError, TransientBackendError
from agents.llm_availability import (
    AVAILABLE,
    LlmAvailability,
    classify_backend_error,
    http_status_kind,
)

BASE = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)


def make_av(**kw):
    calls = {"now": BASE}
    rand_value = kw.pop("rand_value", 0.0)

    def clock():
        return calls["now"]

    def rand():
        return rand_value

    return LlmAvailability(clock=clock, random=rand, **kw), calls


def test_initial_state_available():
    av, _ = make_av()
    assert av.is_available() is True
    snap = av.snapshot()
    assert snap["state"] == AVAILABLE
    assert snap["since"] is None
    assert snap["reason"] == ""
    assert snap["attempts"] == 0
    assert snap["next_probe_at"] is None


def test_backoff_sequence_and_cap():
    # rand=0.5 -> zero jitter, so delays are the raw backoff values.
    av, calls = make_av(rand_value=0.5, base_seconds=30, factor=2, cap_seconds=1800)

    # Each failed probe: delay = min(30 * 2**(n-1), 1800), capped at 30 minutes.
    expected_delays = [30, 60, 120, 240, 480, 960, 1800, 1800]
    for attempt, delay in enumerate(expected_delays, start=1):
        assert av.report_failure("still down", "quota", now=calls["now"]) is (attempt == 1)
        assert av.attempts == attempt
        probe_at = calls["now"] + timedelta(seconds=delay)
        assert av.next_probe_at == probe_at
        # A probe scheduled for `probe_at` is due once that instant has passed.
        calls["now"] = probe_at + timedelta(seconds=60)
        assert av.due_for_probe(now=calls["now"]) is True


def test_jitter_bounds():
    # rand = 0.0 -> max negative jitter (-10%)
    av, calls = make_av(rand_value=0.0, base_seconds=30, factor=1, cap_seconds=3600)
    av.report_failure("q", "quota", now=BASE)
    assert av.next_probe_at == BASE + timedelta(seconds=27)

    # rand = 1.0 -> max positive jitter (+10%)
    av, calls = make_av(rand_value=1.0, base_seconds=30, factor=1, cap_seconds=3600)
    av.report_failure("q", "quota", now=BASE)
    assert av.next_probe_at == BASE + timedelta(seconds=33)

    # rand = 0.5 -> centred, no jitter
    av, calls = make_av(rand_value=0.5, base_seconds=30, factor=1, cap_seconds=3600)
    av.report_failure("q", "quota", now=BASE)
    assert av.next_probe_at == BASE + timedelta(seconds=30)


def test_only_one_transition_and_inbox_signal_per_outage():
    av, calls = make_av(base_seconds=30, factor=2, cap_seconds=1800)
    assert av.report_failure("q", "quota", now=BASE) is True  # transition
    assert av.report_failure("q2", "quota", now=BASE) is False  # no new transition
    assert av.report_failure("q3", "quota", now=BASE) is False
    assert av.attempts == 3


def test_success_transitions_back_to_available():
    av, calls = make_av(base_seconds=30, factor=2, cap_seconds=1800)
    av.report_failure("q", "quota", now=BASE)
    assert av.is_available() is False
    calls["now"] = BASE.replace(minute=1)
    assert av.report_success(now=calls["now"]) is True  # transition
    assert av.is_available() is True
    assert av.attempts == 0
    assert av.next_probe_at is None
    assert av.snapshot()["state"] == AVAILABLE
    # Already available: no second transition
    assert av.report_success(now=calls["now"]) is False


def test_due_for_probe_false_when_available():
    av, calls = make_av()
    av.report_failure("q", "quota", now=BASE)
    assert av.due_for_probe(now=BASE) is False
    av.report_success(now=BASE)
    assert av.due_for_probe(now=BASE) is False


@pytest.mark.parametrize(
    "status,expected",
    [
        (400, None),  # our bug, not a provider failure
        (401, "auth"),
        (402, "quota"),
        (403, "auth"),
        (429, "rate_limit"),
        (500, "server"),
        (502, "server"),
        (503, "server"),
        (504, "server"),
        (None, None),
    ],
)
def test_http_status_kind(status, expected):
    assert http_status_kind(status) == expected


def test_classify_backend_error():
    assert classify_backend_error(TransientBackendError("x", status_code=429)) == "rate_limit"
    assert classify_backend_error(TransientBackendError("x", status_code=500)) == "server"
    assert classify_backend_error(NonTransientBackendError("x", status_code=401)) == "auth"
    assert classify_backend_error(NonTransientBackendError("x", status_code=402)) == "quota"
    assert classify_backend_error(NonTransientBackendError("x", status_code=403)) == "auth"
    # 400 is NOT a provider failure -> keep old Rimando behaviour
    assert classify_backend_error(NonTransientBackendError("x", status_code=400)) is None
    # network error (kind set on the exception)
    assert classify_backend_error(TransientBackendError("x", kind="network")) == "network"
    # non-BackendError -> None
    assert classify_backend_error(ValueError("boom")) is None
