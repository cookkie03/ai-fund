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
from interface.mcp_server import build_server
from tests.interface.conftest import BROKER_SECRET

CHANGE_TOOLS = {
    "add_to_watchlist",
    "remove_from_watchlist",
    "add_dossier_note",
    "start_analysis",
    "mark_inbox_read",
}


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


def _server(instance, allow_changes=False):
    client = connect(instance.url, instance.account, actor="mcp", read_only=not allow_changes)
    return build_server(client, allow_changes=allow_changes)


def test_read_only_by_default(instance):
    tools, [denied] = _call(_server(instance), ("add_to_watchlist", {"ticker": "NVDA", "confirm": True}))
    names = {tool.name for tool in tools}
    assert not names & CHANGE_TOOLS
    assert all(tool.annotations.read_only_hint for tool in tools)
    assert all(tool.output_schema and tool.description for tool in tools)
    assert "Unknown tool" in _error(denied)
    assert instance.db.connection.execute("SELECT COUNT(*) FROM watchlist").fetchone()[0] == 0


def test_no_tool_touches_orders_risk_or_secrets(instance):
    tools, _ = _call(_server(instance, allow_changes=True))
    changes = {tool.name for tool in tools if not tool.annotations.read_only_hint}
    assert changes == CHANGE_TOOLS
    assert not [tool.name for tool in tools if "secret" in tool.name or "setting" in tool.name]


def test_changes_need_an_account_and_confirmation(instance):
    with pytest.raises(RuntimeCallError, match="--account"):
        build_server(connect(instance.url), allow_changes=True)

    note = {"ticker": "AAPL", "text": "Check inventory", "command_id": "note-1"}
    _, [unconfirmed, first, repeated] = _call(
        _server(instance, allow_changes=True),
        ("add_dossier_note", note),
        ("add_dossier_note", {**note, "confirm": True}),
        ("add_dossier_note", {**note, "confirm": True}),
    )
    assert "confirmation_required" in _error(unconfirmed)
    assert first.structured_content == repeated.structured_content
    # Audit trail: one accepted command, written by the MCP server.
    commands = [e for e in instance.runtime.event_log.since(0) if e.type.startswith("command.")]
    assert [(e.type, e.actor) for e in commands] == [("command.accepted", "mcp")]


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


def test_api_refuses_changes_with_the_read_only_token(instance):
    """Second barrier: even a tool offered by mistake cannot change anything."""
    client = connect(instance.url, instance.account, read_only=True)
    note = {"ticker": "AAPL", "text": "x", "confirm": True}
    _, [denied] = _call(build_server(client, allow_changes=True), ("add_dossier_note", note))
    assert "unauthorized: HTTP 403: This token is read-only" in _error(denied)
    assert not [e for e in instance.runtime.event_log.since(0) if e.type.startswith("command.")]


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
