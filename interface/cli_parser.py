"""Arguments of every CLI command."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
from typing import Any, NoReturn

from config import env as env_names
from config.defaults import DEFAULT_RUNTIME_URL
from interface import cli_commands as commands
from interface.client import DEFAULT_TIMEOUT_S


class UsageError(Exception):
    """The command line is not valid."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        # argparse would print and exit here; main() decides between text and JSON.
        raise UsageError(f"{message}\n{self.format_usage().strip()}")


def _ticker(value: str) -> str:
    return value.upper().strip()


def _limit(value: str) -> int:
    number = int(value)
    if not 1 <= number <= 500:
        raise argparse.ArgumentTypeError("must be between 1 and 500")
    return number


def _offset(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("must be 0 or more")
    return number


# Options shared by many commands, passed as argparse "parents".
_OUTPUT = argparse.ArgumentParser(add_help=False)
_OUTPUT.add_argument("--json", action="store_true", help="Output JSON")

_PAGE = argparse.ArgumentParser(add_help=False)
_PAGE.add_argument("--limit", type=_limit, default=50, help="Max entries, newest first (1-500)")
_PAGE.add_argument("--offset", type=_offset, default=0, help="Skip the newest N entries")

_CHANGE = argparse.ArgumentParser(add_help=False)
_CHANGE.add_argument("-y", "--yes", action="store_true", help="Confirm the change without a prompt")
# ``question`` is what a person is asked before a sensitive change; None asks nothing.
_CHANGE.set_defaults(changes_state=True, question=None)


def _add_read(
    subparsers: Any,
    name: str,
    help: str,
    read: str,
    columns: Sequence[str] = (),
    filters: Sequence[str] = (),
    paged: bool = False,
) -> argparse.ArgumentParser:
    """Add a command that prints ``/v1/read/<read>``; ``filters`` are arguments sent to the API."""
    parents = [_OUTPUT, _PAGE] if paged else [_OUTPUT]
    parser = subparsers.add_parser(name, help=help, parents=parents)
    parser.set_defaults(handler=commands.cmd_read, read=read, columns=columns, filters=filters)
    return parser


def _add_change(subparsers: Any, name: str, help: str, handler: Any) -> argparse.ArgumentParser:
    """Add a command that changes something: it accepts ``--yes``."""
    parser = subparsers.add_parser(name, help=help, parents=[_OUTPUT, _CHANGE])
    parser.set_defaults(handler=handler)
    return parser


def _add_group(subparsers: Any, name: str, help: str) -> Any:
    return subparsers.add_parser(name, help=help).add_subparsers(dest="subcommand", required=True)


def build_parser() -> argparse.ArgumentParser:
    """The parser of the ``ai-fund`` command."""
    parser = _Parser(prog="ai-fund", description="Autonomous Agent Office CLI")
    parser.add_argument(
        "--runtime",
        dest="runtime_url",
        default=None,
        help=f"Runtime base URL (default: {env_names.RUNTIME_URL} or {DEFAULT_RUNTIME_URL})",
    )
    parser.add_argument("--account", default=None, help="Account id (default: the first running account)")
    parser.add_argument(
        "--non-interactive",
        action="store_true",
        help="For agents and scripts: JSON output, no prompts, changes need --account and --yes",
    )
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S, help="Seconds to wait for an answer")
    parser.add_argument(
        "--command-id", default=None, help="Id of this change: repeating it with the same id runs it once"
    )
    parser.set_defaults(json=False, changes_state=False)
    subparsers = parser.add_subparsers(dest="command", required=True)

    _add_process_commands(subparsers)
    _add_office_commands(subparsers)
    _add_research_commands(subparsers)
    _add_portfolio_commands(subparsers)
    _add_system_commands(subparsers)
    return parser


def _add_process_commands(subparsers: Any) -> None:
    p_run = subparsers.add_parser("run", help="Run the AI Fund Runtime process")
    p_run.add_argument("--poll-interval", type=float, default=None, help=argparse.SUPPRESS)
    p_run.add_argument("--host", default=None, help="Host to bind API")
    p_run.add_argument("--port", type=int, default=None, help="Port to bind API")
    p_run.add_argument("--token", default=None, help="Bearer token for API auth")

    p_mcp = subparsers.add_parser("mcp", help="Serve AI Fund to an MCP client over stdio")
    p_mcp.add_argument(
        "--allow-changes", action="store_true", help="Also offer the tools that change something (needs --account)"
    )

    subparsers.add_parser("schema", help="Print exit codes and the JSON Schema of every output")

    sp_config = _add_group(subparsers, "config", "Configuration utilities")
    sp_config.add_parser("check", help="Verify configuration validity", parents=[_OUTPUT])


def _add_office_commands(subparsers: Any) -> None:
    p_status = subparsers.add_parser("status", help="Show the state of the Runtime", parents=[_OUTPUT])
    p_status.set_defaults(handler=commands.cmd_status)

    p_accounts = subparsers.add_parser("accounts", help="List the accounts of this instance", parents=[_OUTPUT])
    p_accounts.set_defaults(handler=commands.cmd_accounts)

    _add_read(subparsers, "agents", "List agents and what they are doing", "agents",
              columns=("name", "status", "model", "last_activity_ts", "today_tokens"))

    p_tasks = _add_read(subparsers, "tasks", "List Scheduled tasks", "scheduled_tasks", paged=True,
                        columns=("id", "agent", "chat", "when_ts", "status", "reason"), filters=("status",))
    p_tasks.add_argument("--status", default=None, help="Filter by status")

    p_task = _add_change(subparsers, "task", "Create a manual Scheduled task on a ticker", commands.cmd_task)
    p_task.add_argument("ticker", type=_ticker, help="Ticker symbol (e.g. AAPL)")
    p_task.add_argument("--agent", default="portfolio_manager", help="Target agent")
    p_task.add_argument("--reason", default="Manual task via CLI", help="Task reason/note")
    p_task.add_argument("--when", default=None, help="Due ISO timestamp (defaults to now)")

    p_say = _add_change(subparsers, "say", "Send a message to an agent's chat", commands.cmd_say)
    p_say.add_argument("agent", help="Agent name (e.g. portfolio_manager, market_analyst)")
    p_say.add_argument("chat", help="Chat topic or ticker (e.g. AAPL, macro)")
    p_say.add_argument("text", help="Message text")

    sp_cycles = _add_group(subparsers, "cycles", "Inspect analysis cycles")
    p_cycles_list = _add_read(sp_cycles, "list", "List analysis cycles", "cycles", paged=True,
                              columns=("id", "ticker", "status", "opened_ts", "closed_ts", "outcome"),
                              filters=("ticker", "status"))
    p_cycles_list.add_argument("--ticker", type=_ticker, default=None, help="Filter by ticker")
    p_cycles_list.add_argument("--status", default=None, help="Filter by status")
    p_cycles_show = sp_cycles.add_parser("show", help="Show cycle details and messages", parents=[_OUTPUT])
    p_cycles_show.add_argument("cycle_id", type=int, help="Cycle ID")
    p_cycles_show.set_defaults(handler=commands.cmd_cycles_show)

    sp_chat = _add_group(subparsers, "chat", "Inspect agent chats")
    p_chat_show = _add_read(sp_chat, "show", "Show the latest messages in a chat, oldest first", "chat",
                            columns=("id", "author", "ts", "kind", "text"), filters=("agent", "topic", "limit"))
    p_chat_show.add_argument("agent", help="Agent name")
    p_chat_show.add_argument("topic", help="Chat topic (ticker or theme)")
    p_chat_show.add_argument("--limit", type=_limit, default=50, help="Max messages (1-500)")


def _add_research_commands(subparsers: Any) -> None:
    sp_state = _add_group(subparsers, "state", "Inspect ticker state")
    p_state_show = sp_state.add_parser("show", help="Show current state for a ticker", parents=[_OUTPUT])
    p_state_show.add_argument("ticker", type=_ticker, help="Ticker symbol")
    p_state_show.set_defaults(handler=commands.cmd_state_show)

    sp_dossier = _add_group(subparsers, "dossier", "Inspect ticker research")
    p_dossier_list = _add_read(sp_dossier, "list", "List researched tickers", "dossiers", filters=("limit",),
                               columns=("ticker", "status", "direction", "conviction", "updated_ts"))
    p_dossier_list.add_argument("--limit", type=_limit, default=50, help="Max entries (1-500)")
    p_dossier_show = _add_read(sp_dossier, "show", "Show the full dossier of a ticker", "dossier",
                               filters=("ticker",))
    p_dossier_show.add_argument("ticker", type=_ticker, help="Ticker symbol")
    p_note = _add_change(sp_dossier, "note", "Add a note to a dossier", commands.cmd_dossier_note)
    p_note.add_argument("ticker", type=_ticker, help="Ticker symbol")
    p_note.add_argument("text", help="Note text")

    p_proposals = _add_read(subparsers, "proposals", "List trade proposals", "proposals",
                            columns=("id", "ticker", "agent", "direction", "status", "submitted_ts"),
                            filters=("ticker", "status", "limit"))
    p_proposals.add_argument("--ticker", type=_ticker, default=None, help="Filter by ticker")
    p_proposals.add_argument("--status", default=None, help="Filter by status")
    p_proposals.add_argument("--limit", type=_limit, default=50, help="Max entries (1-500)")

    sp_watchlist = _add_group(subparsers, "watchlist", "Manage watchlist tickers")
    _add_read(sp_watchlist, "list", "List watchlist tickers", "watchlist",
              columns=("ticker", "added_ts", "note"))
    p_add = _add_change(sp_watchlist, "add", "Add ticker to watchlist", commands.cmd_watchlist_add)
    p_add.add_argument("ticker", type=_ticker, help="Ticker symbol")
    p_add.add_argument("--note", default="", help="Optional note")
    p_remove = _add_change(sp_watchlist, "remove", "Remove ticker from watchlist", commands.cmd_watchlist_remove)
    p_remove.add_argument("ticker", type=_ticker, help="Ticker symbol")

    p_news = _add_read(subparsers, "news", "Show stored news", "news", filters=("ticker", "before", "limit"))
    p_news.add_argument("--ticker", type=_ticker, default=None, help="Filter by ticker")
    p_news.add_argument("--before", default=None, help="Next page: the 'next_before' of the previous one")
    p_news.add_argument("--limit", type=_limit, default=20, help="Max entries (1-500)")

    p_calendar = _add_read(subparsers, "calendar", "Show macro and earnings events", "calendar",
                           columns=("ts", "kind", "ticker", "title", "importance"), filters=("from", "to"))
    p_calendar.add_argument("--from", default=None, help="First ISO timestamp")
    p_calendar.add_argument("--to", default=None, help="Last ISO timestamp")

    p_briefing = _add_read(subparsers, "briefing", "Report what changed recently", "briefing", filters=("since",))
    p_briefing.add_argument("--since", default=None, help="ISO timestamp (default: since the last visit)")

    sp_data = _add_group(subparsers, "data", "Data cache operations")
    p_refresh = _add_change(sp_data, "refresh", "Trigger data pre-fetch refresh", commands.cmd_data_refresh)
    p_refresh.add_argument("--force", action="store_true", help="Force refresh even if not stale")
    p_refresh.add_argument("--kinds", default=None, help="Comma-separated data kinds")


def _add_portfolio_commands(subparsers: Any) -> None:
    sp_orders = _add_group(subparsers, "orders", "Inspect and manage orders")
    p_list = _add_read(sp_orders, "list", "List orders", "orders", paged=True, filters=("ticker", "status"),
                       columns=("id", "ticker", "side", "status", "approval_status", "client_order_id",
                                "broker_order_id", "created_ts"))
    p_list.add_argument("--ticker", type=_ticker, default=None, help="Filter by ticker")
    p_list.add_argument("--status", default=None, help="Filter by status")
    p_show = _add_read(sp_orders, "show", "Show one order with its events", "order", filters=("order_id",))
    p_show.add_argument("order_id", type=int, help="Order ID")
    p_approve = _add_change(sp_orders, "approve", "Approve a pending order", commands.cmd_orders_approve)
    p_approve.add_argument("order_id", type=int, help="Order ID to approve")
    p_approve.set_defaults(question="Confirm approval of order #{order_id}?")
    p_reject = _add_change(sp_orders, "reject", "Reject a pending order", commands.cmd_orders_reject)
    p_reject.add_argument("order_id", type=int, help="Order ID to reject")
    p_reject.add_argument("--reason", default="User rejected via CLI", help="Rejection reason")
    _add_change(sp_orders, "sync", "Synchronize orders with broker", commands.cmd_orders_sync)

    sp_trades = _add_group(subparsers, "trades", "Inspect trades")
    p_trades = _add_read(sp_trades, "list", "List trades", "trades", paged=True, filters=("ticker", "status"),
                         columns=("id", "ticker", "qty", "entry_price", "exit_price", "exit_reason",
                                  "opened_ts", "closed_ts"))
    p_trades.add_argument("--ticker", type=_ticker, default=None, help="Filter by ticker")
    p_trades.add_argument("--open-only", dest="status", action="store_const", const="open", default=None,
                          help="Only open trades")

    sp_portfolio = _add_group(subparsers, "portfolio", "Inspect portfolio")
    _add_read(sp_portfolio, "show", "Show the last saved portfolio snapshot", "portfolio")
    _add_change(sp_portfolio, "sync", "Sync portfolio snapshot from broker", commands.cmd_portfolio_sync)

    _add_read(subparsers, "limits", "Show the risk limits and how much of each is used", "risk_limits")


def _add_system_commands(subparsers: Any) -> None:
    p_inbox = _add_read(subparsers, "inbox", "View and manage system inbox", "inbox", paged=True,
                        columns=("id", "ts", "read", "kind", "text"), filters=("unread_only",))
    p_inbox.add_argument("--unread-only", action="store_true", help="Show only unread items")
    p_inbox.add_argument("--mark-read", type=int, default=None, help="Mark item ID as read")
    p_inbox.add_argument("-y", "--yes", action="store_true", help="Confirm --mark-read without a prompt")
    p_inbox.set_defaults(handler=commands.cmd_inbox, question=None)

    p_halt = _add_change(subparsers, "halt", "Emergency halt: stop all trading", commands.cmd_halt)
    p_halt.add_argument("--no-cancel-open", dest="cancel_open", action="store_false",
                        help="Leave open orders at the broker")
    p_halt.set_defaults(question="Confirm shutdown of the trading system?")

    p_resume = _add_change(subparsers, "resume", "Resume trading after halt", commands.cmd_resume)
    p_resume.set_defaults(question="Confirm resumption of trading operations?")
