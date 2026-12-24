"""POST /v1/commands/{name}: validates and executes a typed runtime command."""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING, Any

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import ValidationError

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

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


_COMMAND_MAP = {
    "enqueue_task": EnqueueTask,
    "change_task": ChangeTask,
    "say": Say,
    "upsert_annotation": UpsertAnnotation,
    "strike_annotation": StrikeAnnotation,
    "add_dossier_note": AddDossierNote,
    "add_watchlist": AddWatchlist,
    "decide_proposal": DecideProposal,
    "review_trade": ReviewTrade,
    "remove_watchlist": RemoveWatchlist,
    "approve_order": ApproveOrder,
    "update_risk_limits": UpdateRiskLimits,
    "close_position": ClosePosition,
    "modify_exit": ModifyExit,
    "reject_order": RejectOrder,
    "halt": Halt,
    "resume": Resume,
    "reconcile_broker": ReconcileBroker,
    "refresh_data": RefreshData,
    "mark_inbox_read": MarkInboxRead,
    "ingest_alert": IngestAlert,
    "update_settings": UpdateSettings,
    "restore_settings": RestoreSettings,
    "update_prompt": UpdatePrompt,
    "restore_prompt": RestorePrompt,
    "set_secret": SetSecret,
    "clear_secret": ClearSecret,
    "test_connection": TestConnection,
    "backup_db": BackupDB,
    "forward_news": ForwardNews,
    "add_news_source": AddNewsSource,
    "set_news_source_enabled": SetNewsSourceEnabled,
    "remove_news_source": RemoveNewsSource,
    "refresh_news": RefreshNews,
    "bridge_say": BridgeSay,
    "bridge_rename_conversation": BridgeRenameConversation,
    "bridge_archive_conversation": BridgeArchiveConversation,
    "bridge_stop": BridgeStop,
    "bridge_action_decide": BridgeActionDecide,
    "mark_briefing_seen": MarkBriefingSeen,
}


def register_command_routes(app: FastAPI, _resolve_runtime: Any, store: Any, supervisor: Any, verify_auth: Any) -> tuple[Any, ...]:
    """POST /v1/commands/{name}: validates and executes a typed runtime command."""
    @app.post("/v1/commands/{name}", dependencies=[Depends(verify_auth)])
    async def execute_command(name: str, request: Request) -> Response:
        normalized_name = name.lower().replace("-", "_")
        cmd_cls = _COMMAND_MAP.get(normalized_name)
        if not cmd_cls:
            raise HTTPException(status_code=404, detail=f"Command '{name}' not found")

        try:
            body = await request.json() if await request.body() else {}
            cmd = cmd_cls.model_validate(body)
        except ValidationError as val_err:
            raise HTTPException(status_code=422, detail=val_err.errors(include_input=False, include_context=False)) from val_err
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        command_id = request.headers.get("Idempotency-Key")
        actor = request.headers.get("X-Actor", "client")
        if isinstance(cmd, (AddDossierNote, DecideProposal)) and (
            not command_id
            or not command_id.strip()
            or not request.headers.get("X-Actor", "").strip()
        ):
            raise HTTPException(status_code=422, detail="Idempotency-Key and X-Actor are required")

        rt = _resolve_runtime(request)
        res = await asyncio.to_thread(rt.execute, cmd, actor, command_id)

        # LLM-relevant setting changes must restart the account runtime.
        if (
            res.ok
            and isinstance(cmd, UpdateSettings)
            and supervisor is not None
        ):
            account_id = request.path_params.get("account_id")
            if account_id and any(
                k.startswith("agents.") and k.endswith((".model", ".endpoint"))
                for k in cmd.changes
            ):
                store.bump_config_version(account_id)
                supervisor.restart_if_running(account_id)

        if isinstance(cmd, RefreshData):
            return JSONResponse(status_code=202, content=res.model_dump())
        return JSONResponse(status_code=200, content=res.model_dump())

    return execute_command,
