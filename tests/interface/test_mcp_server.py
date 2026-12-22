"""The MCP server: tools offered, permissions, errors, and a real session over stdio."""

from __future__ import annotations

import json
import os
import sys

import anyio
import httpx
import pytest
from mcp import Client, StdioServerParameters

from interface.client import RuntimeCallError, RuntimeClient, connect
from interface.mcp_server import _INSTRUCTIONS, build_server
from tests.interface.conftest import BROKER_SECRET


def _call(target, *calls):
    """Open one MCP session, run ``(tool, arguments)`` calls and return the tools and the results."""

    async def _session():
        async with Client(target) as session:
            tools = (await session.list_tools()).tools
            return tools, [await session.call_tool(name, arguments) for name, arguments in calls]

    return anyio.run(_session)


def _error(result) -> str:
    assert result.is_error
    return result.content[0].text


def _server(instance):
    return build_server(connect(instance.url, instance.account, read_only=True))


def test_every_tool_is_read_only_and_described(instance):
    tools, [denied] = _call(_server(instance), ("add_to_watchlist", {"ticker": "NVDA"}))
    assert all(tool.annotations.read_only_hint for tool in tools)
    assert all(tool.output_schema and tool.description for tool in tools)
    assert "Unknown tool" in _error(denied)


def test_the_token_of_the_server_cannot_change_anything(instance):
    """Second barrier: the API refuses a change even if a tool tried one."""
    client = connect(instance.url, instance.account, read_only=True)
    with pytest.raises(RuntimeCallError, match="read-only") as error:
        client.command("add_watchlist", {"ticker": "NVDA"})
    assert error.value.code == "unauthorized"
    assert not [e for e in instance.runtime.event_log.since(0) if e.type.startswith("command.")]


def test_every_read_tool_answers_without_secrets(instance):
    arguments = {
        "get_cycle": {"cycle_id": 1},
        "get_chat": {"agent": "portfolio_manager", "topic": "AAPL"},
        "get_dossier": {"ticker": "AAPL"},
    }
    connect(instance.url, instance.account).command("add_dossier_note", {"ticker": "AAPL", "text": "x"})
    tools, _ = _call(_server(instance))
    _, results = _call(_server(instance), *[(t.name, arguments.get(t.name, {})) for t in tools])
    for tool, result in zip(tools, results, strict=True):
        assert not result.is_error, (tool.name, result.content)
        text = json.dumps(result.structured_content)
        assert BROKER_SECRET not in text and "test-internal-token" not in text


def test_errors_reach_the_agent_with_their_code(instance, monkeypatch):
    _, [invalid, missing] = _call(
        _server(instance), ("list_cycles", {"limit": 0}), ("get_cycle", {"cycle_id": 999})
    )
    assert "limit" in _error(invalid)
    assert "not_found" in _error(missing)

    monkeypatch.setenv("AI_FUND_API_TOKEN", "wrong-token")
    _, [unauthorized] = _call(_server(instance), ("list_cycles", {}))
    assert "unauthorized" in _error(unauthorized)
    assert "wrong-token" not in _error(unauthorized)


def test_timeout_is_reported():
    def _slow(request):
        raise httpx.ReadTimeout("slow", request=request)

    http = httpx.Client(transport=httpx.MockTransport(_slow), base_url="http://runtime.test")
    _, [result] = _call(build_server(RuntimeClient(client=http)), ("get_status", {}))
    assert "timeout" in _error(result)


def test_research_workflow_over_stdio(instance):
    """The non-destructive workflow of issue #63: a real client starts ``ai-fund mcp``."""
    server = StdioServerParameters(
        command=sys.executable,
        args=["-m", "interface.cli", "--runtime", instance.url, "--account", instance.account, "mcp"],
        env=dict(os.environ),
    )
    _, [status, cycles, cycle, orders] = _call(
        server,
        ("get_status", {}),
        ("list_cycles", {"ticker": "AAPL"}),
        ("get_cycle", {"cycle_id": 1}),
        ("list_orders", {"ticker": "AAPL"}),
    )
    assert status.structured_content["halted"] is False
    assert cycles.structured_content["result"][0]["outcome"] == "deferred"
    assert cycle.structured_content["messages"][0]["text"] == "Margins look solid"
    assert [o["approval_status"] for o in orders.structured_content["result"]] == ["pending"]


def test_instructions_do_not_say_which_kind_of_account_is_used():
    # The software does not know whether an account is paper or live, so it must not tell an agent.
    assert "paper" not in _INSTRUCTIONS.lower()
