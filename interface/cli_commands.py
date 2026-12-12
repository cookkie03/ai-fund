"""CLI subcommands that talk to the runtime: tasks, chat, cycles, state, watchlist, orders, trades, portfolio, data, inbox and halt."""

from __future__ import annotations

import argparse
import json
from collections.abc import Sequence
from typing import Any, TextIO

from interface.client import RuntimeClient


def format_table(headers: Sequence[str], rows: Sequence[Sequence[Any]]) -> str:
    """Format rows as a neat text table."""
    if not rows:
        return "No entries found."

    str_rows = [[str(cell) if cell is not None else "" for cell in row] for row in rows]
    col_widths = [len(h) for h in headers]
    for row in str_rows:
        for idx, cell in enumerate(row):
            if idx < len(col_widths):
                col_widths[idx] = max(col_widths[idx], len(cell))
            else:
                col_widths.append(len(cell))

    fmt = "  ".join(f"{{:<{w}}}" for w in col_widths)
    lines = [fmt.format(*headers), fmt.format(*("-" * w for w in col_widths))]
    for row in str_rows:
        padded = row + [""] * (len(col_widths) - len(row))
        lines.append(fmt.format(*padded))
    return "\n".join(lines)


def cmd_task(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    ticker = args.ticker.upper().strip()
    agent = args.agent.strip()
    reason = args.reason.strip()
    when_ts = args.when.strip() if args.when else None

    res = client.command(
        "enqueue_task",
        {"agent": agent, "ticker": ticker, "reason": reason, "when_ts": when_ts},
    )
    if not res.ok:
        out.write(f"Task enqueue failed: {res.reasons}\n")
        return 1

    task_id = res.data.get("task_id")
    due = res.data.get("due", when_ts)
    out.write(f"Enqueued manual task #{task_id} for {agent} on {ticker} (due: {due})\n")
    return 0


def cmd_say(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    agent = args.agent.strip()
    chat = args.chat.strip()
    text = args.text.strip()

    res = client.command("say", {"agent": agent, "chat": chat, "text": text})
    if not res.ok:
        out.write(f"Say failed: {res.reasons}\n")
        return 1

    msg_id = res.data.get("message_id")
    out.write(f"Message #{msg_id} appended to chat '{chat}' ({agent})\n")
    if "task_id" in res.data:
        task_id = res.data["task_id"]
        out.write(f"Enqueued manual task #{task_id} for PM on {chat.upper()}\n")

    return 0


def cmd_cycles_list(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    rows = client.read("cycles", {"ticker": args.ticker, "limit": args.limit})
    if getattr(args, "json", False):
        out.write(json.dumps(rows, indent=2) + "\n")
        return 0

    headers = ["ID", "TICKER", "STATUS", "OPENED", "CLOSED", "OUTCOME"]
    table_rows = [
        [
            r["id"],
            r["ticker"],
            r["status"],
            r["opened_ts"],
            r.get("closed_ts") or "-",
            r.get("outcome") or "-",
        ]
        for r in rows
    ]
    out.write(format_table(headers, table_rows) + "\n")
    return 0


def cmd_cycles_show(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    cycle_id = args.cycle_id
    try:
        cycle = client.read("cycle", {"cycle_id": cycle_id})
    except Exception as exc:
        out.write(f"Cycle #{cycle_id} not found: {exc}\n")
        return 1

    if getattr(args, "json", False):
        out.write(json.dumps(cycle, indent=2) + "\n")
        return 0

    out.write(f"Cycle #{cycle['id']} on {cycle['ticker']}:\n")
    out.write(f"  Status:  {cycle['status']}\n")
    out.write(f"  Opened:  {cycle['opened_ts']}\n")
    out.write(f"  Closed:  {cycle.get('closed_ts') or '-'}\n")
    out.write(f"  Outcome: {cycle.get('outcome') or '-'}\n")

    budget_used = cycle.get("budget_used", {})
    out.write(
        f"  Budget:  messages={budget_used.get('messages', 0)}, "
        f"subagents={budget_used.get('subagents', 0)}, total={budget_used.get('total', 0)}\n"
    )

    messages = cycle.get("messages", [])
    out.write(f"\nMessages ({len(messages)}):\n")
    if messages:
        headers = ["ID", "AUTHOR", "TIMESTAMP", "TEXT"]
        rows = [[m["id"], m["author"], m["ts"], m["text"][:80]] for m in messages]
        out.write(format_table(headers, rows) + "\n")
    else:
        out.write("  No messages in this cycle.\n")

    return 0


def cmd_chat_show(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    agent = args.agent.strip()
    topic = args.topic.strip()
    messages = client.read("chat", {"agent": agent, "topic": topic, "limit": args.limit})

    if getattr(args, "json", False):
        out.write(json.dumps(messages, indent=2) + "\n")
        return 0

    out.write(f"Chat '{topic}' for agent '{agent}' ({len(messages)} messages):\n")
    if messages:
        headers = ["ID", "AUTHOR", "TIMESTAMP", "KIND", "TEXT"]
        rows = [
            [m["id"], m["author"], m["ts"], m["kind"], m["text"][:80]]
            for m in messages
        ]
        out.write(format_table(headers, rows) + "\n")
    else:
        out.write("  Chat is empty.\n")
    return 0


def cmd_state_show(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    ticker = args.ticker.upper().strip()
    state_data = client.read("ticker_state", {"ticker": ticker})

    if not state_data:
        out.write(f"No state found for {ticker}.\n")
        return 0

    if getattr(args, "json", False):
        out.write(json.dumps(state_data, indent=2) + "\n")
    else:
        out.write(f"Ticker state for {ticker}:\n")
        out.write(str(state_data) + "\n")
    return 0


def cmd_watchlist_list(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    items = client.read("watchlist")
    if getattr(args, "json", False):
        out.write(json.dumps(items, indent=2) + "\n")
        return 0

    headers = ["TICKER", "ADDED_TS", "NOTE"]
    rows = [[it["ticker"], it["added_ts"], it.get("note") or ""] for it in items]
    out.write(format_table(headers, rows) + "\n")
    return 0


def cmd_watchlist_add(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    ticker = args.ticker.upper().strip()
    note = getattr(args, "note", "") or ""
    res = client.command("add_watchlist", {"ticker": ticker, "note": note})
    if res.ok:
        out.write(f"Added {ticker} to watchlist.\n")
        return 0
    out.write(f"Failed to add {ticker} to watchlist: {res.reasons}\n")
    return 1


def cmd_watchlist_remove(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    ticker = args.ticker.upper().strip()
    res = client.command("remove_watchlist", {"ticker": ticker})
    if res.ok:
        out.write(f"Removed {ticker} from watchlist.\n")
        return 0
    out.write(f"Ticker {ticker} was not in watchlist.\n")
    return 0


def cmd_orders_list(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    rows = client.read("orders", {"ticker": args.ticker, "status": args.status, "limit": args.limit})
    if getattr(args, "json", False):
        out.write(json.dumps(rows, indent=2) + "\n")
        return 0

    headers = ["ID", "TICKER", "SIDE", "STATUS", "APPROVAL", "CLIENT_ID", "BROKER_ID", "CREATED"]
    table_rows = [
        [
            r["id"],
            r["ticker"],
            r["side"],
            r["status"],
            r["approval_status"],
            r["client_order_id"],
            r.get("broker_order_id") or "-",
            r["created_ts"],
        ]
        for r in rows
    ]
    out.write(format_table(headers, table_rows) + "\n")
    return 0


def ask_confirm(prompt: str, auto_yes: bool = False) -> bool:
    if auto_yes:
        return True
    try:
        ans = input(f"{prompt} [y/N]: ")
        return ans.strip().lower() in ("y", "yes")
    except (EOFError, OSError):
        return False


def cmd_orders_approve(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    order_id = args.order_id
    auto_yes = getattr(args, "yes", False)
    if not ask_confirm(f"Confirm approval of order #{order_id}?", auto_yes):
        out.write("Operation cancelled.\n")
        return 1

    res = client.command("approve_order", {"order_id": order_id, "confirm": True})
    if res.ok:
        out.write(f"Order #{order_id} approved successfully: status={res.data.get('status')}\n")
        return 0
    else:
        out.write(
            f"Order #{order_id} approval failed / deferred: "
            f"status={res.data.get('status')}, reasons={res.reasons}\n"
        )
        return 1


def cmd_orders_reject(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    order_id = args.order_id
    reason = getattr(args, "reason", "User rejected via CLI")
    res = client.command("reject_order", {"order_id": order_id, "reason": reason})
    out.write(f"Order #{order_id} rejected: {tuple(res.reasons)}\n")
    return 0


def cmd_orders_sync(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    res = client.command("reconcile_broker")
    orders_synced = res.data.get("orders_synced", 0)
    out.write(f"Synced with broker: {orders_synced} order(s) updated []\n")
    return 0


def cmd_trades_list(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    ticker = args.ticker.upper().strip() if args.ticker else None
    open_only = getattr(args, "open_only", False)
    status = "open" if open_only else None

    trades = client.read("trades", {"ticker": ticker, "status": status})
    if getattr(args, "json", False):
        out.write(json.dumps(trades, indent=2) + "\n")
        return 0

    headers = ["ID", "TICKER", "QTY", "ENTRY_PX", "EXIT_PX", "EXIT_REASON", "OPENED", "CLOSED"]
    rows = [
        [
            t["id"],
            t["ticker"],
            t["qty"],
            t["entry_price"],
            t.get("exit_price") or "-",
            t.get("exit_reason") or "-",
            t["opened_ts"],
            t.get("closed_ts") or "-",
        ]
        for t in trades
    ]
    out.write(format_table(headers, rows) + "\n")
    return 0


def cmd_portfolio_sync(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    res = client.command("reconcile_broker")
    if not res.ok:
        out.write(f"Portfolio sync failed: {res.reasons}\n")
        return 1

    p = client.read("portfolio")
    if not p:
        out.write("No portfolio data returned.\n")
        return 1

    now_ts = p.get("ts", "")
    equity = float(p.get("equity", 0.0))
    cash = float(p.get("cash", 0.0))
    positions = p.get("positions", [])

    if getattr(args, "json", False):
        out.write(json.dumps(p, indent=2) + "\n")
        return 0

    out.write(f"Portfolio synchronized at {now_ts}:\n")
    out.write(f"  Equity:    ${equity:,.2f}\n")
    out.write(f"  Cash:      ${cash:,.2f}\n")
    out.write(f"  Positions: {len(positions)}\n")
    for pos in positions:
        sym = pos.get("symbol", "")
        qty = pos.get("quantity", 0)
        mv = pos.get("market_value", 0.0)
        out.write(f"    - {sym}: {qty} shares (${float(mv):,.2f})\n")
    return 0


def cmd_data_refresh(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    kinds = args.kinds.split(",") if getattr(args, "kinds", None) else None
    force = getattr(args, "force", False)
    res = client.command("refresh_data", {"force": force, "kinds": kinds})
    count = res.data.get("count", 0)
    out.write(f"Data refresh completed: {count} items processed.\n")
    return 0


def cmd_inbox(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    mark_read = getattr(args, "mark_read", None)
    if mark_read is not None:
        client.command("mark_inbox_read", {"item_id": mark_read})
        out.write(f"Marked inbox item #{mark_read} as read.\n")
        return 0

    unread_only = getattr(args, "unread_only", False)
    limit = getattr(args, "limit", 50)
    items = client.read("inbox", {"unread_only": unread_only, "limit": limit})

    if getattr(args, "json", False):
        out.write(json.dumps(items, indent=2) + "\n")
        return 0

    headers = ["ID", "TS", "READ", "KIND", "TEXT"]
    rows = [
        [
            it["id"],
            it["ts"],
            "Yes" if it.get("read") else "No",
            it["kind"],
            it["text"][:80],
        ]
        for it in items
    ]
    out.write(format_table(headers, rows) + "\n")
    return 0


def cmd_halt(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    cancel_open = getattr(args, "cancel_open", True)
    auto_yes = getattr(args, "yes", False)
    if not ask_confirm("Confirm shutdown of the trading system?", auto_yes):
        out.write("Operation cancelled.\n")
        return 1

    client.command("halt", {"cancel_open": cancel_open, "confirm": True})
    out.write(f"System halted. Trading stopped (cancel_open={cancel_open}).\n")
    return 0


def cmd_resume(client: RuntimeClient, args: argparse.Namespace, out: TextIO) -> int:
    auto_yes = getattr(args, "yes", False)
    if not ask_confirm("Confirm resumption of trading operations?", auto_yes):
        out.write("Operation cancelled.\n")
        return 1

    client.command("resume", {"confirm": True})
    out.write("System resumed. Trading allowed.\n")
    return 0
