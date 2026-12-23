"""Command handlers that touch orders, positions and risk: approvals, halt, broker sync and reconciliation, exits and risk limits."""

from __future__ import annotations

import json
import logging
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from runtime.commands import (
    ApproveOrder,
    ClosePosition,
    CommandResult,
    Halt,
    ModifyExit,
    ReconcileBroker,
    RejectOrder,
    Resume,
    UpdateRiskLimits,
)

if TYPE_CHECKING:
    from runtime.command_dispatch import RuntimeContext


logger = logging.getLogger(__name__)


def handle_approve_order(ctx: RuntimeContext, cmd: ApproveOrder, actor: str) -> CommandResult:
    order = ctx.office.db.get_order(cmd.order_id)
    fresh_ctx = ctx.office.build_risk_gate_context(ticker=order["ticker"] if order else None)
    outcome = ctx.office.order_flow.approve(cmd.order_id, ctx=fresh_ctx)
    if outcome.status in ("submitted", "approved"):
        return CommandResult(
            ok=True,
            data={"order_id": cmd.order_id, "status": outcome.status, "reasons": outcome.reasons},
        )
    else:
        return CommandResult(
            ok=False,
            data={"order_id": cmd.order_id, "status": outcome.status},
            reasons=outcome.reasons,
        )


def handle_reject_order(ctx: RuntimeContext, cmd: RejectOrder, actor: str) -> CommandResult:
    outcome = ctx.office.order_flow.reject(cmd.order_id, reason=cmd.reason)
    return CommandResult(
        ok=True,
        data={"order_id": cmd.order_id, "status": outcome.status, "reasons": outcome.reasons},
    )


def handle_halt(ctx: RuntimeContext, cmd: Halt, actor: str) -> CommandResult:
    ctx.office.halt.halt(cancel_open=cmd.cancel_open)
    return CommandResult(ok=True, data={"halted": True, "cancel_open": cmd.cancel_open})


def handle_resume(ctx: RuntimeContext, cmd: Resume, actor: str) -> CommandResult:
    ctx.office.halt.resume()
    return CommandResult(ok=True, data={"halted": False})


def _trail_stops(office: Any, positions: Any) -> None:
    """Feed each held position's broker price to the trailing stop of its open trade."""
    trade_manager = getattr(office, "trade_manager", None)
    if trade_manager is None or not positions:
        return
    open_tickers = {t.upper() for t in office.db.open_trade_tickers()}
    for pos in positions:
        get = pos.get if isinstance(pos, dict) else lambda k, d=None, p=pos: getattr(p, k, d)
        symbol, price = get("symbol"), get("current_price")
        if not symbol or str(symbol).upper() not in open_tickers or price is None or float(price) <= 0:
            continue
        try:
            trade_manager.on_price(str(symbol), price)
        except Exception:
            # One ticker's failure must not stop the others (code standards 3.4).
            logger.exception("Trailing stop update failed for %s", symbol)


def _with_live_exits(position: Any, live_exits: dict[str, Any]) -> Any:
    """The position with the stop and target working at the broker; the stop only when it covers every share."""
    if not isinstance(position, dict):
        return position
    exits = live_exits.get(str(position.get("symbol", "")).upper())
    if exits is None:
        return position
    covered = exits.stop is not None and exits.stop_quantity >= Decimal(str(position.get("qty") or 0))
    return {
        **position,
        "stop_price": float(exits.stop) if covered else None,
        "target_price": float(exits.target) if exits.target is not None else None,
    }


def sync_portfolio(office: Any, event_log: Any, actor: str) -> dict[str, Any]:
    """Sync broker orders and write a portfolio snapshot (equity, cash, positions).

    Shared by the manual ``reconcile_broker`` command and ``PortfolioSyncJob``,
    so the cockpit always shows the broker's current portfolio.
    """
    changed = office.order_flow.sync_broker_orders()

    env = office.get_env()
    reader = getattr(office, "broker_reader", None) or getattr(env, "broker_reader", None)
    acc = reader.get_account() if reader else {}
    positions = reader.get_positions() if reader else ()

    _trail_stops(office, positions)
    positions = [_with_live_exits(p, office.order_flow.live_exits) for p in positions]

    equity = float(acc.get("equity", 0.0) if isinstance(acc, dict) else getattr(acc, "equity", 0.0))
    cash = float(acc.get("cash", 0.0) if isinstance(acc, dict) else getattr(acc, "cash", 0.0))

    # Runs every few seconds: write a snapshot and notify the cockpit only when the
    # broker state actually changed, so the DB and the event stream do not fill up.
    positions_json = json.dumps(positions, sort_keys=True, default=str)
    last = office.db.latest_portfolio_snapshot()
    if (
        not changed
        and last is not None
        and round(float(last["equity"]), 2) == round(equity, 2)
        and round(float(last["cash"]), 2) == round(cash, 2)
        and last["positions_json"] == positions_json
    ):
        return {"orders_synced": 0, "portfolio_synced": False}

    now_ts = office.get_now_iso()
    with office.db.transaction():
        office.db.insert_portfolio_snapshot(
            equity=equity,
            cash=cash,
            positions=positions_json,
            ts=now_ts,
        )
        event_log.append(
            type="portfolio.synced",
            subject="portfolio",
            payload={
                "ts": now_ts,
                "equity": equity,
                "cash": cash,
                "positions_count": len(positions),
            },
            actor=actor,
        )
    return {"orders_synced": len(changed), "portfolio_synced": True}


def handle_reconcile_broker(ctx: RuntimeContext, cmd: ReconcileBroker, actor: str) -> CommandResult:
    return CommandResult(ok=True, data=sync_portfolio(ctx.office, ctx.event_log, actor))


def handle_update_risk_limits(
    ctx: RuntimeContext, cmd: UpdateRiskLimits, actor: str
) -> CommandResult:
    from execution.risk_limits import (
        LimitsValidationError,
        RiskLimitsStore,
        defaults_from_settings,
    )

    store = RiskLimitsStore(ctx.office.db, defaults_from_settings(ctx.office.settings.limits))
    try:
        active = store.update(cmd.limits, cmd.reason, actor)
    except LimitsValidationError as exc:
        return CommandResult(ok=False, reasons=exc.reasons)
    return CommandResult(
        ok=True,
        data={"version": active.version, "limits": active.limits,
              "updated_ts": active.updated_ts, "updated_by": active.updated_by},
    )


def _position_exits(ctx: RuntimeContext) -> Any:
    from execution.position_exits import PositionExits

    office = ctx.office
    return PositionExits(
        office.db,
        office.order_flow.broker,
        office.halt,
        office.order_flow.trade_manager,
        event_log=ctx.event_log,
    )


def _open_trade_and_price(ctx: RuntimeContext, ticker: str) -> tuple[dict | None, Any]:
    from decimal import Decimal

    from runtime import portfolio

    sym = ticker.upper().strip()
    conn = ctx.office.db.connection
    row = conn.execute(
        "SELECT * FROM trades WHERE ticker = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1",
        (sym,),
    ).fetchone()
    if row is None:
        return None, None
    trade = dict(row)
    price = portfolio.current_price(conn, sym)
    if price is None:
        price = trade["entry_price"]
    return trade, Decimal(str(price))


def _dec_or_none(value: Any) -> Any:
    from decimal import Decimal

    return Decimal(str(value)) if value is not None else None


def _price_or_none(value: Any) -> Any:
    """A price typed by the user, in cents: the broker refuses more decimals."""
    from execution.order_draft import round_to_cents

    return round_to_cents(value) if value is not None else None


def handle_close_position(ctx: RuntimeContext, cmd: ClosePosition, actor: str) -> CommandResult:
    trade, price = _open_trade_and_price(ctx, cmd.ticker)
    if trade is None:
        return CommandResult(ok=False, reasons=[f"No open position on {cmd.ticker.upper()}"])
    exits = _position_exits(ctx)
    gate_ctx = ctx.office.build_risk_gate_context()
    qty, limit = _dec_or_none(cmd.qty), _price_or_none(cmd.limit_price)
    if cmd.dry_run:
        preview = exits.preview_close(trade, qty, cmd.order_type, limit, price, gate_ctx)
        if ctx.office.halt.is_halted():
            preview["risk_gate"] = {"allowed": False, "reasons": [
                "System is halted: all order submissions blocked"]}
        return CommandResult(ok=True, data={"dry_run": True, **preview})
    ok, data, reasons = exits.close(trade, qty, cmd.order_type, limit, price, gate_ctx, actor)
    return CommandResult(ok=ok, data=data, reasons=reasons)


def handle_modify_exit(ctx: RuntimeContext, cmd: ModifyExit, actor: str) -> CommandResult:
    trade, price = _open_trade_and_price(ctx, cmd.ticker)
    if trade is None:
        return CommandResult(ok=False, reasons=[f"No open position on {cmd.ticker.upper()}"])
    exits = _position_exits(ctx)
    gate_ctx = ctx.office.build_risk_gate_context()
    stop, target = _price_or_none(cmd.stop_price), _price_or_none(cmd.target_price)
    if cmd.dry_run:
        preview = exits.preview_modify(trade, stop, target, price, gate_ctx)
        return CommandResult(ok=True, data={"dry_run": True, **preview})
    ok, data, reasons = exits.modify(trade, stop, target, price, gate_ctx, actor)
    return CommandResult(ok=ok, data=data, reasons=reasons)
