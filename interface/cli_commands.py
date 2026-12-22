"""CLI commands that talk to the Runtime. Each one prints its result; a failure is an exception."""

from __future__ import annotations

import argparse
import json
from collections.abc import Sequence
from typing import Any, TextIO

from interface.client import RuntimeCallError, RuntimeClient

_MAX_CELL = 80


def format_table(headers: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    """Format rows as a neat text table."""
    if not rows:
        return "No entries found."
    cells = [["-" if cell is None else str(cell)[:_MAX_CELL] for cell in row] for row in rows]
    widths = [max(len(row[i]) for row in [headers, *cells]) for i in range(len(headers))]
    lines = [headers, ["-" * width for width in widths], *cells]
    return "\n".join(
        "  ".join(cell.ljust(width) for cell, width in zip(line, widths, strict=True))
        for line in lines
    )


def show(args: argparse.Namespace, out: TextIO, data: Any, text: str) -> None:
    """Print ``data`` as JSON for scripts and agents, or ``text`` for a person."""
    out.write((json.dumps(data, indent=2) if args.json else text) + "\n")


# --- Reads ---


def cmd_read(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    """Print one read of the API: the parser says which one, its filters and its table columns."""
    filters = {name: getattr(args, name) for name in args.filters}
    if hasattr(args, "offset"):
        data: Any = client.read_page(args.read, filters, args.limit, args.offset)
    else:
        data = client.read(args.read, filters)

    if not data:
        text = "No entries found."
    elif args.columns:
        headers = [column.upper() for column in args.columns]
        text = format_table(headers, [[row.get(c) for c in args.columns] for row in data])
    else:
        text = json.dumps(data, indent=2)
    show(args, out, data, text)


def cmd_status(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    health = client.health()
    show(args, out, health, "\n".join(f"{name}: {value}" for name, value in health.items()))


def cmd_accounts(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    accounts = client.accounts()
    rows = [[a["id"], a["name"], a["status"], a["status_detail"]] for a in accounts]
    show(args, out, accounts, format_table(["ID", "NAME", "STATUS", "DETAIL"], rows))


def cmd_cycles_show(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    cycle = client.read("cycle", {"cycle_id": args.cycle_id})
    messages = [[m["id"], m["author"], m["ts"], m["text"]] for m in cycle["messages"]]
    text = (
        f"Cycle #{cycle['id']} on {cycle['ticker']}:\n"
        f"  Status:  {cycle['status']}\n"
        f"  Opened:  {cycle['opened_ts']}\n"
        f"  Closed:  {cycle['closed_ts'] or '-'}\n"
        f"  Outcome: {cycle['outcome'] or '-'}\n"
        f"  Budget:  {cycle['budget_used']}\n"
        f"\nMessages ({len(messages)}):\n"
        + format_table(["ID", "AUTHOR", "TIMESTAMP", "TEXT"], messages)
    )
    show(args, out, cycle, text)


def cmd_state_show(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    state = client.read("ticker_state", {"ticker": args.ticker})
    text = f"Ticker state for {args.ticker}:\n{state}" if state else f"No state found for {args.ticker}."
    show(args, out, state, text)


# --- Changes: cli.py has already asked for the confirmation they need ---


def cmd_task(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"agent": args.agent, "ticker": args.ticker, "reason": args.reason, "when_ts": args.when}
    data = client.command("enqueue_task", payload, command_id=args.command_id).data
    show(args, out, data, f"Enqueued manual task #{data['task_id']} for {args.agent} on {args.ticker} (due: {data['due']})")


def cmd_say(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"agent": args.agent, "chat": args.chat, "text": args.text}
    data = client.command("say", payload, command_id=args.command_id).data
    text = f"Message #{data['message_id']} appended to chat '{args.chat}' ({args.agent})"
    if "task_id" in data:
        text += f"\nEnqueued manual task #{data['task_id']} for PM on {args.chat.upper()}"
    show(args, out, data, text)


def cmd_dossier_note(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"ticker": args.ticker, "text": args.text}
    data = client.command("add_dossier_note", payload, command_id=args.command_id).data
    show(args, out, data, f"Note added to the {args.ticker} dossier (version {data['version']}).")


def cmd_watchlist_add(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"ticker": args.ticker, "note": args.note}
    data = client.command("add_watchlist", payload, command_id=args.command_id).data
    show(args, out, data, f"Added {args.ticker} to watchlist.")


def cmd_watchlist_remove(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    data = client.command("remove_watchlist", {"ticker": args.ticker}, command_id=args.command_id).data
    show(args, out, data, f"Removed {args.ticker} from watchlist.")


def cmd_orders_approve(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"order_id": args.order_id, "confirm": True}
    data = client.command("approve_order", payload, command_id=args.command_id).data
    show(args, out, data, f"Order #{args.order_id} approved successfully: status={data['status']}")


def cmd_orders_reject(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"order_id": args.order_id, "reason": args.reason}
    data = client.command("reject_order", payload, command_id=args.command_id).data
    show(args, out, data, f"Order #{args.order_id} rejected: status={data['status']}")


def cmd_orders_sync(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    data = client.command("reconcile_broker", command_id=args.command_id).data
    show(args, out, data, f"Synced with broker: {data['orders_synced']} order(s) updated")


def cmd_portfolio_sync(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    client.command("reconcile_broker", command_id=args.command_id)
    portfolio = client.read("portfolio")
    if not portfolio:
        raise RuntimeCallError("not_found", "No portfolio data returned.")
    positions = [
        [p.get("symbol"), p.get("quantity"), p.get("market_value")] for p in portfolio["positions"]
    ]
    text = (
        f"Portfolio synchronized at {portfolio['ts']}:\n"
        f"  Equity:    ${portfolio['equity']:,.2f}\n"
        f"  Cash:      ${portfolio['cash']:,.2f}\n"
        + format_table(["SYMBOL", "SHARES", "VALUE"], positions)
    )
    show(args, out, portfolio, text)


def cmd_data_refresh(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"force": args.force, "kinds": args.kinds.split(",") if args.kinds else None}
    data = client.command("refresh_data", payload, command_id=args.command_id).data
    show(args, out, data, "Data refresh started in the background.")


def cmd_inbox(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    if args.mark_read is None:
        cmd_read(client, args, out)
        return
    data = client.command("mark_inbox_read", {"item_id": args.mark_read}, command_id=args.command_id).data
    show(args, out, data, f"Marked inbox item #{args.mark_read} as read.")


def cmd_halt(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    payload = {"cancel_open": args.cancel_open, "confirm": True}
    data = client.command("halt", payload, command_id=args.command_id).data
    show(args, out, data, f"System halted. Trading stopped (cancel_open={args.cancel_open}).")


def cmd_resume(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> None:
    data = client.command("resume", {"confirm": True}, command_id=args.command_id).data
    show(args, out, data, "System resumed. Trading allowed.")
