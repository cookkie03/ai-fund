"""Effort levels come from the provider when it declares them."""

import httpx
import pytest

from agents.effort import closest_effort, provider_efforts


@pytest.mark.parametrize(
    ("wanted", "supported", "expected"),
    [
        ("medium", ["high", "medium", "low"], "medium"),
        ("medium", ["xhigh", "high"], "high"),
        ("medium", ["high", "low"], "low"),  # equally near: the cheaper one
        ("low", ["high", "none"], "high"),  # "none" would switch reasoning off
        ("medium", [], "medium"),
        ("medium", ["turbo"], "medium"),
    ],
)
def test_closest_effort(wanted, supported, expected):
    assert closest_effort(wanted, supported) == expected


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ({"data": [{"id": "m", "reasoning": {"supported_efforts": ["high", "low"]}}]}, ["high", "low"]),
        ({"data": [{"id": "m", "reasoning": {"supported_efforts": None}}]}, []),
        ({"data": [{"id": "m"}]}, []),
        ({"data": [{"id": "other"}]}, []),
        ({"error": "not here"}, []),
        ([], []),
    ],
)
def test_provider_efforts_reads_only_what_is_declared(monkeypatch, body, expected):
    def get(url, **options):
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "get", get)
    assert provider_efforts("http://llm/v1", "k", "m") == expected


def test_an_unreachable_model_list_does_not_stop_the_agent(monkeypatch):
    def get(url, **options):
        raise httpx.ConnectError("down")

    monkeypatch.setattr(httpx, "get", get)
    assert provider_efforts("http://llm/v1", "k", "m") == []
