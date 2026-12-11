"""Tools shared by all specialist analysts."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from agents.backend import ToolSpec
from tools import schemas

if TYPE_CHECKING:
    from tools.environment import AgentEnvironment


def add_analyst_tools(
    env: AgentEnvironment,
    tools: list[ToolSpec],
    make_tool: Callable[..., ToolSpec],
    *,
    role: str,
    agent_name: str,
    chat_id: int | None,
    cycle_id: int | None,
) -> None:
    """Tools shared by all specialist analysts."""
    def handle_write_analysis(ticker: str, section_text: str) -> dict[str, Any]:
        sym = ticker.upper().strip()
        state = env._get_or_create_ticker_state(sym)
        analyses = state.setdefault("analyses", {})
        analyses[agent_name] = section_text
        env._recompute_draft_if_possible(sym, state)
        with env.db.transaction():
            env.db.set_ticker_state(sym, state, updated_ts=env._now_iso())
            env.db.write_dossier_section(sym, "desks", {
                "agent": agent_name, "section": role, "text": section_text,
                "ts": env._now_iso(), "reference_date": env._now_iso()[:10],
                "confidence": None, "status": "active",
            }, agent_name, env._now_iso())
        return {"status": "ok", "ticker": sym, "agent": agent_name}

    tools.append(
        make_tool(
            name="write_analysis",
            description="Update your specialist analysis section in the ticker state.",
            input_model=schemas.WriteAnalysisInput,
            handler=handle_write_analysis,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_suggest(ticker: str, direction: str, conviction: float) -> dict[str, Any]:
        sym = ticker.upper().strip()
        dir_val = direction.lower().strip()
        if dir_val not in ("buy", "sell", "hold"):
            raise ValueError(
                f"Invalid direction: {direction}. Must be 'buy', 'sell', or 'hold'"
            )
        if conviction < 0.0 or conviction > 1.0:
            raise ValueError(f"Conviction must be between 0.0 and 1.0, got {conviction}")

        state = env._get_or_create_ticker_state(sym)
        suggestions = state.setdefault("suggestions", {})
        suggestions[agent_name] = {"direction": dir_val, "conviction": float(conviction)}
        env._recompute_draft_if_possible(sym, state)
        env.db.set_ticker_state(sym, state, updated_ts=env._now_iso())
        return {
            "status": "ok",
            "ticker": sym,
            "agent": agent_name,
            "direction": dir_val,
            "conviction": float(conviction),
        }

    tools.append(
        make_tool(
            name="suggest",
            description="Suggest trading direction (buy/sell/hold) and conviction (0..1).",
            input_model=schemas.SuggestInput,
            handler=handle_suggest,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )

    def handle_set_coefficients(
        ticker: str,
        k_entry: float | None = None,
        risk_fraction: float | None = None,
        k_stop: float | None = None,
        k_tp: float | None = None,
        k_trail_act: float | None = None,
        k_trail: float | None = None,
    ) -> dict[str, Any]:
        sym = ticker.upper().strip()

        # Competence check
        if role == "risk_analyst":
            if any(v is not None for v in (k_stop, k_tp, k_trail_act, k_trail)):
                raise ValueError(
                    "risk_analyst may only set k_entry and risk_fraction"
                )
            if k_entry is None and risk_fraction is None:
                raise ValueError("Must provide k_entry or risk_fraction")
        elif role == "technical_analyst":
            if any(v is not None for v in (k_entry, risk_fraction)):
                raise ValueError(
                    "technical_analyst may only set k_stop, k_tp, k_trail_act, k_trail"
                )
            if k_stop is None and k_tp is None and k_trail_act is None and k_trail is None:
                raise ValueError("Must provide at least one technical coefficient")
        else:
            raise ValueError(
                f"Agent {agent_name} ({role}) is not authorized to set coefficients"
            )

        # Bounds checking
        if k_entry is not None and (k_entry < 0.0 or k_entry > 10.0):
            raise ValueError(f"k_entry out of bounds [0.0, 10.0]: {k_entry}")
        if risk_fraction is not None and (risk_fraction <= 0.0 or risk_fraction > 1.0):
            raise ValueError(f"risk_fraction out of bounds (0.0, 1.0]: {risk_fraction}")
        if k_stop is not None and (k_stop <= 0.0 or k_stop > 20.0):
            raise ValueError(f"k_stop out of bounds (0.0, 20.0]: {k_stop}")
        if k_tp is not None and (k_tp <= 0.0 or k_tp > 50.0):
            raise ValueError(f"k_tp out of bounds (0.0, 50.0]: {k_tp}")
        if k_trail_act is not None and (k_trail_act <= 0.0 or k_trail_act > 20.0):
            raise ValueError(f"k_trail_act out of bounds (0.0, 20.0]: {k_trail_act}")
        if k_trail is not None and (k_trail <= 0.0 or k_trail > 20.0):
            raise ValueError(f"k_trail out of bounds (0.0, 20.0]: {k_trail}")

        state = env._get_or_create_ticker_state(sym)
        coeffs = state.setdefault("coefficients", {})
        if k_entry is not None:
            coeffs["k_entry"] = float(k_entry)
        if risk_fraction is not None:
            coeffs["risk_fraction"] = float(risk_fraction)
        if k_stop is not None:
            coeffs["k_stop"] = float(k_stop)
        if k_tp is not None:
            coeffs["k_tp"] = float(k_tp)
        if k_trail_act is not None:
            coeffs["k_trail_act"] = float(k_trail_act)
        if k_trail is not None:
            coeffs["k_trail"] = float(k_trail)

        env._recompute_draft_if_possible(sym, state)
        env.db.set_ticker_state(sym, state, updated_ts=env._now_iso())
        return {"status": "ok", "ticker": sym, "coefficients": coeffs}

    tools.append(
        make_tool(
            name="set_coefficients",
            description=(
                "Set order calculation coefficients strictly by competence and bounds "
                "(Risk Analyst: k_entry, risk_fraction; Technical Analyst: k_stop, k_tp, "
                "k_trail_act, k_trail)."
            ),
            input_model=schemas.SetCoefficientsInput,
            handler=handle_set_coefficients,
            agent_name=agent_name,
            chat_id=chat_id,
        )
    )
