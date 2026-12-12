"""The Bridge tool that proposes capital-moving actions for the operator to confirm."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from runtime.commands import (
    ApproveOrder,
    ClosePosition,
    DecideProposal,
    Halt,
    ModifyExit,
    RejectOrder,
    Resume,
    UpdateRiskLimits,
)
from tools import bridge_schemas

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


CAPITAL_COMMAND_MODELS = {
    "approve_order": ApproveOrder,
    "reject_order": RejectOrder,
    "close_position": ClosePosition,
    "modify_exit": ModifyExit,
    "decide_proposal": DecideProposal,
    "halt": Halt,
    "resume": Resume,
    "update_risk_limits": UpdateRiskLimits,
}


def add_bridge_capital_tools(conversation_id: Any, db: Any, make_tool: Any, on_action_proposed: Any, runtime: Any, tools: Any) -> None:
    """The Bridge tool that proposes capital-moving actions for the operator to confirm."""
    def h_propose_action(
        command: str, payload: dict[str, Any], summary: str
    ) -> dict[str, Any]:
        cmd_name = command.strip().lower()
        cmd_cls = CAPITAL_COMMAND_MODELS.get(cmd_name)
        if not cmd_cls:
            raise ValueError(
                f"Command '{command}' is not a valid capital-affecting action. "
                f"Valid commands: {sorted(CAPITAL_COMMAND_MODELS.keys())}"
            )

        # 1. Validate payload with Pydantic model
        validated_payload = dict(payload)
        # Enable dry_run or confirm for validation check if required by model
        test_payload = dict(validated_payload)
        if "confirm" in cmd_cls.model_fields:
            test_payload["confirm"] = True
        if "dry_run" in cmd_cls.model_fields:
            test_payload["dry_run"] = True

        try:
            cmd_cls.model_validate(test_payload)
        except Exception as exc:
            raise ValueError(f"Invalid payload for {cmd_name}: {exc}") from exc

        # 2. Run preview / dry-run where available
        preview: dict[str, Any] = {"ok": True, "reasons": [], "detail": {}}
        now_iso = runtime.office.get_now_iso()

        if cmd_name in ("close_position", "modify_exit"):
            dry_cmd = cmd_cls.model_validate({**validated_payload, "dry_run": True, "confirm": False})
            res = runtime.execute(dry_cmd, actor="bridge")
            preview = {
                "ok": res.ok,
                "reasons": res.reasons,
                "detail": res.data,
            }
        elif cmd_name == "approve_order":
            order_id = validated_payload.get("order_id")
            ord_row = db.get_order(int(order_id)) if order_id else None
            if not ord_row:
                preview = {"ok": False, "reasons": [f"Order {order_id} not found"], "detail": {}}
            elif ord_row["status"] != "pending_approval":
                preview = {
                    "ok": False,
                    "reasons": [f"Order {order_id} is '{ord_row['status']}', not 'pending_approval'"],
                    "detail": {},
                }
            elif runtime.office.halt.is_halted():
                preview = {
                    "ok": False,
                    "reasons": ["System is halted: all order submissions blocked"],
                    "detail": {},
                }
            else:
                preview = {"ok": True, "reasons": [], "detail": {"order_id": order_id, "ticker": ord_row["ticker"]}}
        elif cmd_name == "decide_proposal":
            prop_id = validated_payload.get("proposal_id")
            prop = db.connection.execute("SELECT * FROM proposals WHERE id = ?", (prop_id,)).fetchone()
            if not prop:
                preview = {"ok": False, "reasons": [f"Proposal {prop_id} not found"], "detail": {}}
            elif prop["status"] != "pending":
                preview = {"ok": False, "reasons": [f"Proposal {prop_id} is already '{prop['status']}'"], "detail": {}}
            else:
                preview = {"ok": True, "reasons": [], "detail": {"proposal_id": prop_id, "ticker": prop["ticker"]}}

        # 3. Create pending bridge_action in DB
        action_id = db.create_bridge_action(
            conversation_id=conversation_id,
            command=cmd_name,
            payload=validated_payload,
            summary=summary.strip(),
            capital=True,
            status="pending",
            preview=preview,
            created_ts=now_iso,
        )

        action_data = {
            "id": action_id,
            "conversation_id": conversation_id,
            "command": cmd_name,
            "payload": validated_payload,
            "summary": summary.strip(),
            "capital": True,
            "status": "pending",
            "preview": preview,
            "result_reasons": [],
            "decided_ts": None,
            "decided_by": None,
        }

        if getattr(db, "event_log", None):
            db.event_log.append(
                "bridge.action",
                f"bridge_action:{action_id}",
                {"conversation_id": conversation_id, "action": action_data},
                actor="bridge",
            )

        if on_action_proposed is not None:
            on_action_proposed(action_id)

        return action_data

    tools.append(
        make_tool(
            "propose_action",
            "Propose a capital-affecting action (approve/reject order, close position, modify exit, decide proposal, halt, resume, update risk limits). Validates payload, prepares preview, and saves action as pending.",
            bridge_schemas.ProposeActionInput,
            h_propose_action,
        )
    )

