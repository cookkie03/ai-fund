"""Core Runtime orchestrating single-writer execution, event log, read model, and lifecycle."""

from __future__ import annotations

import fcntl
import json
import logging
import threading
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from runtime.alert_jobs import PriceAlertJob
from runtime.bridge_handlers import (
    handle_bridge_action_decide,
    handle_bridge_archive_conversation,
    handle_bridge_rename_conversation,
    handle_bridge_say,
    handle_bridge_stop,
    handle_mark_briefing_seen,
)
from runtime.calendar_alert_jobs import EarningsAlertJob, MacroAlertJob
from runtime.commands import (
    AddDossierNote,
    AddNewsSource,
    AddWatchlist,
    ApproveOrder,
    BackupDB,
    BridgeActionDecide,
    BridgeArchiveConversation,
    BridgeRenameConversation,
    BridgeSay,
    BridgeStop,
    ClearSecret,
    ClosePosition,
    CommandResult,
    DecideProposal,
    EnqueueTask,
    ForwardNews,
    Halt,
    IngestAlert,
    MarkBriefingSeen,
    MarkInboxRead,
    ModifyExit,
    ReconcileBroker,
    RefreshData,
    RefreshNews,
    RejectOrder,
    RemoveNewsSource,
    RemoveWatchlist,
    RestorePrompt,
    RestoreSettings,
    Resume,
    Say,
    SetNewsSourceEnabled,
    SetSecret,
    StrikeAnnotation,
    TestConnection,
    UpdatePrompt,
    UpdateRiskLimits,
    UpdateSettings,
    UpsertAnnotation,
)
from runtime.events import Event, EventBus, EventLog
from runtime.handlers import (
    handle_add_dossier_note,
    handle_add_watchlist,
    handle_decide_proposal,
    handle_enqueue_task,
    handle_ingest_alert,
    handle_mark_inbox_read,
    handle_refresh_data,
    handle_remove_watchlist,
    handle_say,
    handle_strike_annotation,
    handle_upsert_annotation,
)
from runtime.jobs import (
    DataRefreshJob,
    ExpirePendingOrdersJob,
    MarketAnalystFixedJob,
    PortfolioSyncJob,
    ReleaseQueuedOrdersJob,
    RetentionJob,
)
from runtime.news_handlers import (
    handle_add_news_source,
    handle_forward_news,
    handle_refresh_news,
    handle_remove_news_source,
    handle_set_news_source_enabled,
)
from runtime.news_job import NewsIngestionJob
from runtime.portfolio_handlers import (
    handle_approve_order,
    handle_close_position,
    handle_halt,
    handle_modify_exit,
    handle_reconcile_broker,
    handle_reject_order,
    handle_resume,
    handle_update_risk_limits,
    sync_portfolio,
)
from runtime.queries import ReadModel
from runtime.scheduler import Scheduler
from runtime.settings_handlers import (
    handle_backup_db,
    handle_clear_secret,
    handle_restore_prompt,
    handle_restore_settings,
    handle_set_secret,
    handle_test_connection,
    handle_update_prompt,
    handle_update_settings,
)

if TYPE_CHECKING:
    from workflows.office import Office

logger = logging.getLogger(__name__)


@dataclass
class RuntimeContext:
    office: Office
    event_log: EventLog
    event_bus: EventBus
    runtime: Runtime
    env: Mapping[str, str] = field(default_factory=dict)


_HANDLER_MAP = {
    EnqueueTask: handle_enqueue_task,
    Say: handle_say,
    UpsertAnnotation: handle_upsert_annotation,
    StrikeAnnotation: handle_strike_annotation,
    AddDossierNote: handle_add_dossier_note,
    AddWatchlist: handle_add_watchlist,
    DecideProposal: handle_decide_proposal,
    RemoveWatchlist: handle_remove_watchlist,
    ApproveOrder: handle_approve_order,
    UpdateRiskLimits: handle_update_risk_limits,
    ClosePosition: handle_close_position,
    ModifyExit: handle_modify_exit,
    RejectOrder: handle_reject_order,
    Halt: handle_halt,
    Resume: handle_resume,
    ReconcileBroker: handle_reconcile_broker,
    RefreshData: handle_refresh_data,
    MarkInboxRead: handle_mark_inbox_read,
    IngestAlert: handle_ingest_alert,
    UpdateSettings: handle_update_settings,
    RestoreSettings: handle_restore_settings,
    UpdatePrompt: handle_update_prompt,
    RestorePrompt: handle_restore_prompt,
    SetSecret: handle_set_secret,
    ClearSecret: handle_clear_secret,
    TestConnection: handle_test_connection,
    BackupDB: handle_backup_db,
    ForwardNews: handle_forward_news,
    AddNewsSource: handle_add_news_source,
    SetNewsSourceEnabled: handle_set_news_source_enabled,
    RemoveNewsSource: handle_remove_news_source,
    RefreshNews: handle_refresh_news,
    BridgeSay: handle_bridge_say,
    BridgeRenameConversation: handle_bridge_rename_conversation,
    BridgeArchiveConversation: handle_bridge_archive_conversation,
    BridgeStop: handle_bridge_stop,
    BridgeActionDecide: handle_bridge_action_decide,
    MarkBriefingSeen: handle_mark_briefing_seen,
}


class Runtime:
    """The single-writer, event-driven runtime process."""

    @classmethod
    def from_settings(
        cls,
        settings: Any = None,
        env: Any = None,
        account_label: str | None = None,
    ) -> Runtime:
        from bootstrap import build_office
        from brokers.alpaca import get_alpaca_credentials
        from runtime.broker_stream import AlpacaTradeUpdateStream
        from storage.secrets import runtime_env

        if env is None:
            # Keys saved from the cockpit live in the secrets store, not in os.environ.
            env = runtime_env()
        office = build_office(settings=settings, env=env)
        creds = get_alpaca_credentials(env=env)
        stream = None
        broker_configured = creds["configured"] and bool(creds.get("trading_url"))

        if broker_configured:

            def _reconcile() -> None:
                if hasattr(office, "order_flow") and office.order_flow:
                    office.order_flow.sync_broker_orders()
                try:
                    office.refresh_data(force=False, kinds=["portfolio"])
                except Exception:
                    pass

            def _on_trade_update(data: Any) -> None:
                """Handle a broker trade update: apply it, then sync portfolio immediately."""
                if hasattr(office, "order_flow") and office.order_flow:
                    try:
                        office.order_flow.apply_broker_update(data)
                    except Exception:
                        logger.exception("Error applying broker update")
                try:
                    sync_portfolio(office, office.event_log, "system:broker_trade_update")
                except Exception:
                    logger.exception("Error syncing portfolio on broker trade update")

            stream = AlpacaTradeUpdateStream(
                api_key=creds["api_key"],
                secret_key=creds["secret_key"],
                trading_url=creds["trading_url"],
                on_trade_update=_on_trade_update
                if hasattr(office, "order_flow") and office.order_flow
                else None,
                on_reconnect=_reconcile,
            )

        rt = cls(office=office, broker_stream=stream, account_label=account_label, env=env)
        rt.broker_configured = broker_configured
        return rt

    def __init__(
        self,
        office: Office,
        broker_stream: Any | None = None,
        account_label: str | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        import os

        self.office = office
        self.broker_stream = broker_stream
        # One Runtime per broker account: the label tells clients which account this is.
        self.account_label = (
            account_label
            or os.environ.get("TRADING_AGENT_ACCOUNT_LABEL", "").strip()
            or "default"
        )
        # Account-scoped environment (threaded from the supervisor so per-account
        # credentials never leak from os.environ).
        self.env = dict(env or {})
        self.bus = EventBus()
        self.event_log = EventLog(db=office.db, bus=self.bus)
        office.db.event_log = self.event_log
        self.read = ReadModel(db_path=office.db.path, runtime=self)

        self.office.event_log = self.event_log
        if hasattr(self.office, "order_flow") and self.office.order_flow:
            self.office.order_flow.event_log = self.event_log
        if hasattr(self.office, "halt") and self.office.halt:
            self.office.halt._event_log = self.event_log
        if hasattr(self.office, "trade_manager") and self.office.trade_manager:
            self.office.trade_manager.event_log = self.event_log

        self._ctx = RuntimeContext(
            office=self.office,
            event_log=self.event_log,
            event_bus=self.bus,
            runtime=self,
            env=self.env,
        )

        self._lock_file: Any = None
        self._command_lock = threading.RLock()
        self.broker_configured = broker_stream is not None
        self.broker_stream_connected = False
        self.broker_stream_error: str | None = None
        self._running = False

        self.scheduler = Scheduler(runtime=self, clock=office.clock)
        self.scheduler.register_job(DataRefreshJob(self))
        self.scheduler.register_job(PortfolioSyncJob(self))
        self.scheduler.register_job(RetentionJob(self))
        self.scheduler.register_job(MarketAnalystFixedJob(self))
        self.scheduler.register_job(ExpirePendingOrdersJob(self))
        self.scheduler.register_job(ReleaseQueuedOrdersJob(self))
        self.scheduler.register_job(PriceAlertJob(self))
        self.scheduler.register_job(EarningsAlertJob(self))
        self.scheduler.register_job(MacroAlertJob(self))
        # News ingestion job
        news_interval = getattr(office.settings.news, "interval_minutes", 15)
        self.scheduler.register_job(NewsIngestionJob(self, interval_minutes=news_interval))
        self.scheduler.bind_events()

        from runtime.bridge_runner import BridgeRunner

        self.bridge_runner = BridgeRunner(runtime=self)
        self.office.db.on_bridge_relay = self.bridge_runner.enqueue_turn

    def reconcile_broker(self) -> None:
        """Run broker reconciliation: sync orders and refresh portfolio."""
        if hasattr(self.office, "order_flow") and self.office.order_flow:
            try:
                self.office.order_flow.sync_broker_orders()
            except Exception:
                logger.exception("Broker order sync failed during reconciliation")
        try:
            self.office.refresh_data(force=False, kinds=["portfolio"])
        except Exception:
            logger.exception("Portfolio refresh failed during reconciliation")

    def _seed_watchlist_if_needed(self) -> None:
        """Seed the starter watchlist once per install.

        The persisted flag survives a later empty watchlist, so a user who clears
        the starter names on purpose is respected.
        """
        from tools.watchlist import add_to_watchlist

        flag_key = "watchlist.seeded"
        if self.office.db.get_flag(flag_key):
            return

        now_iso = self.office.get_now_iso()
        # An existing watchlist predates the flag: treat it as already seeded.
        if self.office.db.list_watchlist():
            self.office.db.set_flag(flag_key, "1", now_iso)
            return

        default_tickers = [
            "NVDA", "MSFT", "AAPL", "GOOGL", "AMZN", "META", "AVGO", "TSLA", "BRK.B", "JPM"
        ]
        with self.office.db.transaction():
            for ticker in default_tickers:
                add_to_watchlist(
                    self.office.db,
                    self.event_log,
                    ticker,
                    reason="Starter watchlist",
                    actor="system:seed",
                    added_ts=now_iso,
                )
            self.office.db.set_flag(flag_key, "1", now_iso)

    def start(self) -> None:
        """Acquire single-writer process lock and start internal services."""
        if self._running:
            return

        db_path = self.office.db.path
        if db_path != Path(":memory:") and self._lock_file is None:
            lock_path = db_path.with_suffix(".db.lock")
            self._lock_file = open(lock_path, "w")
            try:
                fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as err:
                self._lock_file.close()
                self._lock_file = None
                raise RuntimeError(
                    f"Another Runtime process is already running on database: {db_path}"
                ) from err

        self._running = True
        self._seed_watchlist_if_needed()
        # Part B: reconcile cycles left open by a previous crash/restart before the
        # scheduler starts, so they are closed as interrupted and their analysis resumes.
        try:
            recovered = self.office.reconcile_open_cycles()
            if recovered:
                logger.info("Reconciled %d open cycle(s) as interrupted on startup", len(recovered))
        except Exception:
            logger.exception("Failed to reconcile open cycles on startup")
        self.reconcile_broker()
        if self.broker_stream is not None:
            try:
                self.broker_stream.start()
                self.broker_stream_connected = getattr(self.broker_stream, "connected", True)
            except Exception as exc:
                self.broker_stream_connected = False
                self.broker_stream_error = str(exc)
                logger.exception("Failed to start broker stream")

        self.event_log.append(
            type="runtime.started",
            subject="runtime",
            payload={"db_path": str(db_path)},
            actor="runtime",
        )

    def stop(self) -> None:
        """Stop background services and release single-writer lock."""
        if not self._running:
            return

        if self.broker_stream is not None:
            try:
                self.broker_stream.stop()
            except Exception:
                pass
            self.broker_stream_connected = False

        try:
            self.office.stop()
        except Exception:
            logger.exception("Failed to stop Office worker pool")

        try:
            self.event_log.append(
                type="runtime.stopped",
                subject="runtime",
                payload={},
                actor="runtime",
            )
        except Exception:
            pass

        self._running = False

        if self._lock_file is not None:
            try:
                fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_UN)
                self._lock_file.close()
            except Exception:
                pass
            self._lock_file = None

    def execute(self, cmd: Any, actor: str, command_id: str | None = None) -> CommandResult:
        handler = _HANDLER_MAP.get(cmd.__class__)
        if not handler:
            return CommandResult(
                ok=False, reasons=[f"Unknown command type: {cmd.__class__.__name__}"]
            )

        if getattr(cmd, "dry_run", False):
            # Preview: no writes, no command events.
            with self._command_lock:
                return handler(self._ctx, cmd, actor)

        with self._command_lock:
            # 1. Idempotency check: if command_id exists, return saved result
            if command_id:
                existing = self._find_saved_command_result(command_id)
                if existing is not None:
                    return existing

            # 2. Execute handler:
            # Network commands (ApproveOrder, Halt, ReconcileBroker, RefreshData) manage their
            # own split transactions to avoid holding SQLite lock during network calls.
            # Purely local commands run in a single atomic transaction with command.accepted.
            is_network_cmd = isinstance(
                cmd, (ApproveOrder, Halt, ReconcileBroker, RefreshData, ClosePosition, ModifyExit, BridgeActionDecide)
            ) or (
                isinstance(cmd, DecideProposal) and cmd.action == "accept"
            )

            try:
                if is_network_cmd:
                    result = handler(self._ctx, cmd, actor)
                    with self.office.db.transaction():
                        if result.ok:
                            self.event_log.append(
                                type="command.accepted",
                                subject=f"command:{cmd.__class__.__name__}",
                                payload={
                                    "command": cmd.__class__.__name__,
                                    "ok": True,
                                    "data": result.data,
                                    "reasons": result.reasons,
                                },
                                actor=actor,
                                command_id=command_id,
                            )
                        else:
                            self.event_log.append(
                                type="command.rejected",
                                subject=f"command:{cmd.__class__.__name__}",
                                payload={
                                    "command": cmd.__class__.__name__,
                                    "ok": False,
                                    "data": result.data,
                                    "reasons": result.reasons,
                                },
                                actor=actor,
                                command_id=command_id,
                            )
                    return result
                else:
                    with self.office.db.transaction():
                        result = handler(self._ctx, cmd, actor)
                        if result.ok:
                            self.event_log.append(
                                type="command.accepted",
                                subject=f"command:{cmd.__class__.__name__}",
                                payload={
                                    "command": cmd.__class__.__name__,
                                    "ok": True,
                                    "data": result.data,
                                    "reasons": result.reasons,
                                },
                                actor=actor,
                                command_id=command_id,
                            )
                        else:
                            self.event_log.append(
                                type="command.rejected",
                                subject=f"command:{cmd.__class__.__name__}",
                                payload={
                                    "command": cmd.__class__.__name__,
                                    "ok": False,
                                    "data": result.data,
                                    "reasons": result.reasons,
                                },
                                actor=actor,
                                command_id=command_id,
                            )
                    return result
            except Exception as exc:
                logger.exception("Error executing command %s", cmd.__class__.__name__)
                # Outside handler: log rejection
                try:
                    with self.office.db.transaction():
                        self.event_log.append(
                            type="command.rejected",
                            subject=f"command:{cmd.__class__.__name__}",
                            payload={
                                "command": cmd.__class__.__name__,
                                "ok": False,
                                "reasons": [str(exc)],
                                "data": {},
                            },
                            actor=actor,
                            command_id=command_id,
                        )
                except Exception:
                    pass
                return CommandResult(ok=False, reasons=[str(exc)])

    def _find_saved_command_result(self, command_id: str) -> CommandResult | None:
        row = self.office.db.connection.execute(
            """
            SELECT payload FROM events
            WHERE command_id = ? AND type IN ('command.accepted', 'command.rejected')
            ORDER BY id DESC LIMIT 1
            """,
            (command_id,),
        ).fetchone()

        if not row:
            return None

        payload = json.loads(row["payload"])
        return CommandResult(
            ok=bool(payload.get("ok", True)),
            data=payload.get("data", {}),
            reasons=payload.get("reasons", []),
        )

    def subscribe(self, after_id: int | None = None) -> Iterator[Event]:
        """Subscribe to events, replaying historical events since after_id before streaming live."""
        sub = self.bus.subscribe()
        try:
            if after_id is not None:
                yield from self.event_log.since(after_id=after_id)

            yield from sub
        finally:
            sub.unsubscribe()
