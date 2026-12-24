"""The command dispatch table: each runtime command type mapped to its handler, and the context handlers receive."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from runtime.bridge_handlers import (
    handle_bridge_action_decide,
    handle_bridge_archive_conversation,
    handle_bridge_rename_conversation,
    handle_bridge_say,
    handle_bridge_stop,
    handle_mark_briefing_seen,
)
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
    ChangeTask,
    ClearSecret,
    ClosePosition,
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
    ReviewTrade,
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
from runtime.events import EventBus, EventLog
from runtime.handlers import (
    handle_add_dossier_note,
    handle_add_watchlist,
    handle_change_task,
    handle_decide_proposal,
    handle_enqueue_task,
    handle_ingest_alert,
    handle_mark_inbox_read,
    handle_refresh_data,
    handle_remove_watchlist,
    handle_review_trade,
    handle_say,
    handle_strike_annotation,
    handle_upsert_annotation,
)
from runtime.news_handlers import (
    handle_add_news_source,
    handle_forward_news,
    handle_refresh_news,
    handle_remove_news_source,
    handle_set_news_source_enabled,
)
from runtime.portfolio_handlers import (
    handle_approve_order,
    handle_close_position,
    handle_halt,
    handle_modify_exit,
    handle_reconcile_broker,
    handle_reject_order,
    handle_resume,
    handle_update_risk_limits,
)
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
    from runtime.core import Runtime
    from workflows.office import Office


@dataclass
class RuntimeContext:
    office: Office
    event_log: EventLog
    event_bus: EventBus
    runtime: Runtime
    env: Mapping[str, str] = field(default_factory=dict)


HANDLER_MAP = {
    EnqueueTask: handle_enqueue_task,
    ChangeTask: handle_change_task,
    Say: handle_say,
    UpsertAnnotation: handle_upsert_annotation,
    StrikeAnnotation: handle_strike_annotation,
    AddDossierNote: handle_add_dossier_note,
    AddWatchlist: handle_add_watchlist,
    DecideProposal: handle_decide_proposal,
    ReviewTrade: handle_review_trade,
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
