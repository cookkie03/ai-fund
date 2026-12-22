"""The CLI as an external agent uses it: real HTTP, JSON only, no prompts, explicit confirmations."""

from __future__ import annotations

import io
import json
from unittest.mock import patch

import pytest
from pydantic import TypeAdapter

from interface.cli import main
from interface.contract import EXIT_CODES, OUTPUTS, ErrorOutput
from tests.interface.conftest import BROKER_SECRET


@pytest.fixture
def agent(instance):
    """Run a command as an agent; returns the exit code and the parsed JSON."""

    def _run(*args: str, account: str | None = instance.account):
        options = ["--runtime", instance.url, "--non-interactive"]
        if account:
            options += ["--account", account]
        out = io.StringIO()
        with patch("builtins.input", side_effect=AssertionError("prompted an agent")):
            code = main([*options, *args], out=out)
        return code, json.loads(out.getvalue())

    return _run


def _error_code(output: dict) -> str:
    return ErrorOutput.model_validate(output).error.code


def test_research_workflow_from_account_to_dossier(agent, instance):
    """The non-destructive workflow of issue #64, only through the CLI."""
    code, accounts = agent("accounts", account=None)
    assert (code, [a["id"] for a in accounts]) == (0, [instance.account])
    code, cycles = agent("cycles", "list", "--ticker", "aapl")
    assert code == 0
    code, cycle = agent("cycles", "show", str(cycles[0]["id"]))
    assert cycle["messages"][0]["text"] == "Margins look solid"

    code, note = agent("dossier", "note", "AAPL", "Check inventory", "--yes")
    assert code == 0
    code, dossier = agent("dossier", "show", "AAPL")
    assert (code, dossier["version"]) == (0, note["version"])
    assert dossier["notes"][-1]["text"] == "Check inventory"
    # Audit trail: the Runtime knows an agent did it.
    accepted = [e for e in instance.runtime.event_log.since(0) if e.type == "command.accepted"]
    assert [e.actor for e in accepted] == ["cli-agent"]


COMMANDS = {
    "cycles show": ["1"],
    "chat show": ["portfolio_manager", "AAPL"],
    "state show": ["AAPL"],
    "dossier show": ["AAPL"],
    "orders show": ["1"],
    "portfolio sync": ["--yes"],
}


@pytest.mark.parametrize("name", [name for name in OUTPUTS if name != "config check"])
def test_every_output_matches_its_documented_schema(agent, name):
    if name == "dossier show":
        agent("dossier", "note", "AAPL", "A note", "--yes")
    code, output = agent(*name.split(), *COMMANDS.get(name, []))
    assert code == 0, output
    TypeAdapter(OUTPUTS[name]).validate_python(output)


def test_schema_describes_outputs_and_exit_codes(agent):
    code, schema = agent("schema")
    assert code == 0
    assert set(schema["outputs"]) == set(OUTPUTS)
    assert schema["exit_codes"] == {"ok": 0, **EXIT_CODES}


@pytest.mark.parametrize(
    "command",
    [
        ["task", "AAPL"],
        ["say", "portfolio_manager", "AAPL", "Buy"],
        ["dossier", "note", "AAPL", "text"],
        ["watchlist", "add", "NVDA"],
        ["watchlist", "remove", "NVDA"],
        ["orders", "approve", "1"],
        ["orders", "reject", "1"],
        ["orders", "sync"],
        ["portfolio", "sync"],
        ["data", "refresh"],
        ["inbox", "--mark-read", "1"],
        ["halt"],
        ["resume"],
    ],
)
def test_changes_need_confirmation_and_account(agent, instance, command):
    code, output = agent(*command)
    assert (code, _error_code(output)) == (6, "confirmation_required")
    code, output = agent(*command, "--yes", account=None)
    assert (code, _error_code(output)) == (2, "account_required")
    assert not [e for e in instance.runtime.event_log.since(0) if e.type.startswith("command.")]
    assert instance.db.get_order(1)["approval_status"] == "pending"


def test_errors_have_their_own_exit_code(agent, instance, monkeypatch):
    code, output = agent("cycles", "show", "999")
    assert (code, _error_code(output)) == (5, "not_found")
    code, output = agent("cycles", "list", "--limit", "0")
    assert (code, _error_code(output)) == (2, "invalid_input")
    code, output = agent("status", account="acc_9")
    assert (code, _error_code(output)) == (3, "runtime_unavailable")
    code, output = agent("dossier", "note", "NOT A TICKER", "text", "--yes")
    assert (code, _error_code(output)) == (2, "invalid_input")
    code, output = agent("watchlist", "remove", "NVDA", "--yes")
    assert (code, _error_code(output)) == (1, "command_refused")
    monkeypatch.setenv("AI_FUND_API_TOKEN", "wrong-token")
    code, output = agent("cycles", "list")
    assert (code, _error_code(output)) == (4, "unauthorized")


def test_same_command_id_runs_once(agent, instance):
    first = agent("--command-id", "one", "task", "AAPL", "--yes")
    second = agent("--command-id", "one", "task", "AAPL", "--yes")
    assert first == second
    assert len(instance.db.due_scheduled_tasks()) == 1


def test_lists_are_paged_and_filtered(agent):
    assert [o["ticker"] for o in agent("orders", "list")[1]] == ["MSFT", "AAPL"]
    assert [o["ticker"] for o in agent("orders", "list", "--limit", "1", "--offset", "1")[1]] == ["AAPL"]
    assert [o["ticker"] for o in agent("orders", "list", "--ticker", "msft")[1]] == ["MSFT"]


def test_accounts_show_no_credential_detail(agent):
    _, accounts = agent("accounts")
    assert set(accounts[0]) == {"id", "name", "status", "status_detail"}
    assert BROKER_SECRET[-4:] not in json.dumps(accounts)
