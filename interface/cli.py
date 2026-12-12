"""Command line interface of the AI Fund office (thin client over the Runtime)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Callable, Sequence
from typing import Any, TextIO

from config import env as env_names
from config.defaults import DEFAULT_RUNTIME_URL
from config.env import env_value
from config.office_settings import check_config
from interface.cli_commands import (
    cmd_chat_show,
    cmd_cycles_list,
    cmd_cycles_show,
    cmd_data_refresh,
    cmd_halt,
    cmd_inbox,
    cmd_orders_approve,
    cmd_orders_list,
    cmd_orders_reject,
    cmd_orders_sync,
    cmd_portfolio_sync,
    cmd_resume,
    cmd_say,
    cmd_state_show,
    cmd_task,
    cmd_trades_list,
    cmd_watchlist_add,
    cmd_watchlist_list,
    cmd_watchlist_remove,
)
from interface.cli_run import cmd_run
from interface.client import RuntimeClient, RuntimeUnavailable
from storage.auth import read_internal_token


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="trading-agent",
        description="Autonomous Agent Office CLI",
    )
    parser.add_argument(
        "--runtime",
        dest="runtime_url",
        default=None,
        help=f"Runtime base URL (default: {DEFAULT_RUNTIME_URL} or {env_names.RUNTIME_URL})",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    # 1. run
    p_run = subparsers.add_parser("run", help="Run the AI Fund Runtime process")
    p_run.add_argument("--poll-interval", type=float, default=None, help=argparse.SUPPRESS)
    p_run.add_argument("--host", default=None, help="Host to bind API")
    p_run.add_argument("--port", type=int, default=None, help="Port to bind API")
    p_run.add_argument("--token", default=None, help="Bearer token for API auth")
    p_run.set_defaults(handler=cmd_run)

    # 2. task
    p_task = subparsers.add_parser("task", help="Create a manual Scheduled task on a ticker")
    p_task.add_argument("ticker", help="Ticker symbol (e.g. AAPL)")
    p_task.add_argument("--agent", default="portfolio_manager", help="Target agent")
    p_task.add_argument("--reason", default="Manual task via CLI", help="Task reason/note")
    p_task.add_argument("--when", default=None, help="Due ISO timestamp (defaults to now)")
    p_task.set_defaults(handler=cmd_task)

    # 3. say
    p_say = subparsers.add_parser("say", help="Send a message to an agent's chat")
    p_say.add_argument("agent", help="Agent name (e.g. portfolio_manager, market_analyst)")
    p_say.add_argument("chat", help="Chat topic or ticker (e.g. AAPL, macro)")
    p_say.add_argument("text", help="Message text")
    p_say.set_defaults(handler=cmd_say)

    # 4. cycles
    p_cycles = subparsers.add_parser("cycles", help="Inspect analysis cycles")
    sp_cycles = p_cycles.add_subparsers(dest="subcommand", required=True)

    sp_c_list = sp_cycles.add_parser("list", help="List analysis cycles")
    sp_c_list.add_argument("--ticker", default=None, help="Filter by ticker")
    sp_c_list.add_argument("--limit", type=int, default=20, help="Max entries")
    sp_c_list.add_argument("--json", action="store_true", help="Output JSON")
    sp_c_list.set_defaults(handler=cmd_cycles_list)

    sp_c_show = sp_cycles.add_parser("show", help="Show cycle details and messages")
    sp_c_show.add_argument("cycle_id", type=int, help="Cycle ID")
    sp_c_show.add_argument("--json", action="store_true", help="Output JSON")
    sp_c_show.set_defaults(handler=cmd_cycles_show)

    # 5. chat
    p_chat = subparsers.add_parser("chat", help="Inspect agent chats")
    sp_chat = p_chat.add_subparsers(dest="subcommand", required=True)

    sp_ch_show = sp_chat.add_parser("show", help="Show messages in a chat")
    sp_ch_show.add_argument("agent", help="Agent name")
    sp_ch_show.add_argument("topic", help="Chat topic (ticker or theme)")
    sp_ch_show.add_argument("--limit", type=int, default=50, help="Max messages")
    sp_ch_show.add_argument("--json", action="store_true", help="Output JSON")
    sp_ch_show.set_defaults(handler=cmd_chat_show)

    # 6. state
    p_state = subparsers.add_parser("state", help="Inspect ticker state")
    sp_state = p_state.add_subparsers(dest="subcommand", required=True)

    sp_st_show = sp_state.add_parser("show", help="Show current state for a ticker")
    sp_st_show.add_argument("ticker", help="Ticker symbol")
    sp_st_show.add_argument("--json", action="store_true", help="Output JSON")
    sp_st_show.set_defaults(handler=cmd_state_show)

    # 7. watchlist
    p_wl = subparsers.add_parser("watchlist", help="Manage watchlist tickers")
    sp_wl = p_wl.add_subparsers(dest="subcommand", required=True)

    sp_wl_list = sp_wl.add_parser("list", help="List watchlist tickers")
    sp_wl_list.add_argument("--json", action="store_true", help="Output JSON")
    sp_wl_list.set_defaults(handler=cmd_watchlist_list)

    sp_wl_add = sp_wl.add_parser("add", help="Add ticker to watchlist")
    sp_wl_add.add_argument("ticker", help="Ticker symbol")
    sp_wl_add.add_argument("--note", default="", help="Optional note")
    sp_wl_add.set_defaults(handler=cmd_watchlist_add)

    sp_wl_rem = sp_wl.add_parser("remove", help="Remove ticker from watchlist")
    sp_wl_rem.add_argument("ticker", help="Ticker symbol")
    sp_wl_rem.set_defaults(handler=cmd_watchlist_remove)

    # 8. orders
    p_ord = subparsers.add_parser("orders", help="Inspect and manage orders")
    sp_ord = p_ord.add_subparsers(dest="subcommand", required=True)

    sp_ord_list = sp_ord.add_parser("list", help="List orders")
    sp_ord_list.add_argument("--ticker", default=None, help="Filter by ticker")
    sp_ord_list.add_argument("--status", default=None, help="Filter by status")
    sp_ord_list.add_argument("--limit", type=int, default=20, help="Max entries")
    sp_ord_list.add_argument("--json", action="store_true", help="Output JSON")
    sp_ord_list.set_defaults(handler=cmd_orders_list)

    sp_ord_app = sp_ord.add_parser("approve", help="Approve a pending order")
    sp_ord_app.add_argument("order_id", type=int, help="Order ID to approve")
    sp_ord_app.add_argument("-y", "--yes", action="store_true", help="Confirm approval without interactive prompt")
    sp_ord_app.set_defaults(handler=cmd_orders_approve)

    sp_ord_rej = sp_ord.add_parser("reject", help="Reject a pending order")
    sp_ord_rej.add_argument("order_id", type=int, help="Order ID to reject")
    sp_ord_rej.add_argument("--reason", default="User rejected via CLI", help="Rejection reason")
    sp_ord_rej.set_defaults(handler=cmd_orders_reject)

    sp_ord_sync = sp_ord.add_parser("sync", help="Synchronize orders with broker")
    sp_ord_sync.set_defaults(handler=cmd_orders_sync)

    # 9. trades
    p_tr = subparsers.add_parser("trades", help="Inspect trades")
    sp_tr = p_tr.add_subparsers(dest="subcommand", required=True)

    sp_tr_list = sp_tr.add_parser("list", help="List trades")
    sp_tr_list.add_argument("--ticker", default=None, help="Filter by ticker")
    sp_tr_list.add_argument("--open-only", action="store_true", help="Only open trades")
    sp_tr_list.add_argument("--limit", type=int, default=50, help="Max entries")
    sp_tr_list.add_argument("--json", action="store_true", help="Output JSON")
    sp_tr_list.set_defaults(handler=cmd_trades_list)

    # 10. portfolio
    p_port = subparsers.add_parser("portfolio", help="Inspect portfolio")
    sp_port = p_port.add_subparsers(dest="subcommand", required=True)

    sp_p_sync = sp_port.add_parser("sync", help="Sync portfolio snapshot from broker")
    sp_p_sync.add_argument("--json", action="store_true", help="Output JSON")
    sp_p_sync.set_defaults(handler=cmd_portfolio_sync)

    # 11. data
    p_data = subparsers.add_parser("data", help="Data cache operations")
    sp_data = p_data.add_subparsers(dest="subcommand", required=True)

    sp_d_ref = sp_data.add_parser("refresh", help="Trigger data pre-fetch refresh")
    sp_d_ref.add_argument("--force", action="store_true", help="Force refresh even if not stale")
    sp_d_ref.add_argument("--kinds", default=None, help="Comma-separated data kinds")
    sp_d_ref.set_defaults(handler=cmd_data_refresh)

    # 12. inbox
    p_inbox = subparsers.add_parser("inbox", help="View and manage system inbox")
    p_inbox.add_argument("--unread-only", action="store_true", help="Show only unread items")
    p_inbox.add_argument("--limit", type=int, default=50, help="Max items")
    p_inbox.add_argument("--mark-read", type=int, default=None, help="Mark item ID as read")
    p_inbox.add_argument("--json", action="store_true", help="Output JSON")
    p_inbox.set_defaults(handler=cmd_inbox)

    # 13. halt & resume
    p_halt = subparsers.add_parser("halt", help="Emergency halt: stop all trading")
    p_halt.add_argument("--no-cancel-open", dest="cancel_open", action="store_false", default=True)
    p_halt.add_argument("-y", "--yes", action="store_true", help="Confirm halt without interactive prompt")
    p_halt.set_defaults(handler=cmd_halt)

    p_resume = subparsers.add_parser("resume", help="Resume trading after halt")
    p_resume.add_argument("-y", "--yes", action="store_true", help="Confirm resume without interactive prompt")
    p_resume.set_defaults(handler=cmd_resume)

    # 14. config check
    p_cfg = subparsers.add_parser("config", help="Configuration utilities")
    sp_cfg = p_cfg.add_subparsers(dest="subcommand", required=True)
    sp_cfg_chk = sp_cfg.add_parser("check", help="Verify configuration validity")
    sp_cfg_chk.add_argument("--json", action="store_true", help="Output JSON")

    return parser


def main(
    argv: Sequence[str] | None = None,
    client_factory: Callable[[], RuntimeClient] | None = None,
    runtime_factory: Callable[[], Any] | None = None,
    office_factory: Callable[[], Any] | None = None,
    out: TextIO | None = None,
) -> int:
    """CLI entrypoint. Returns exit code (0 on success, non-zero on failure)."""
    out = out or sys.stdout
    parser = build_parser()

    subcmds = (
        "run", "task", "say", "cycles", "chat", "state", "watchlist",
        "orders", "trades", "portfolio", "data", "inbox", "halt", "resume", "config",
    )
    raw_args = list(argv) if argv is not None else sys.argv[1:]
    if any(a in ("-h", "--help") for a in raw_args) and not any(a in subcmds for a in raw_args):
        parser.print_help(out)
        return 0

    try:
        args = parser.parse_args(raw_args)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2

    cmd_name = getattr(args, "command", "")
    sub_name = getattr(args, "subcommand", None)

    # Local command: config check (no Runtime, no DB needed)
    if cmd_name == "config" and sub_name == "check":
        from dotenv import dotenv_values

        from config.office_settings import load_office_settings

        env = {**dotenv_values(".env"), **os.environ}
        problems = check_config(load_office_settings(), env)
        if getattr(args, "json", False):
            out.write(json.dumps({"problems": problems, "ok": not problems}, indent=2) + "\n")
        elif problems:
            out.write("Configuration issues found:\n")
            out.writelines(f"  - {p}\n" for p in problems)
        else:
            out.write("Configuration check passed: no issues found.\n")
        return 1 if problems else 0

    # Command: run (launches the Runtime server)
    if cmd_name == "run":
        factory = runtime_factory or office_factory
        return cmd_run(factory, args, out)

    # All other commands use RuntimeClient
    base_url = (
        getattr(args, "runtime_url", None)
        or env_value(env_names.RUNTIME_URL)
        or DEFAULT_RUNTIME_URL
    )
    token = env_value(env_names.API_TOKEN) or read_internal_token()

    client = (
        client_factory()
        if client_factory is not None
        else RuntimeClient(base_url=base_url, token=token)
    )

    handler = getattr(args, "handler", None)
    if handler is None:
        parser.print_help(out)
        return 1

    try:
        return handler(client, args, out)
    except RuntimeUnavailable as exc:
        out.write(f"{exc}\n")
        return 2
    except Exception as exc:
        out.write(f"Command execution error: {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())
