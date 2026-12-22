"""What an agent needs to run (model, endpoint, effort, prompt) and the record of each model reply."""

from __future__ import annotations

import logging
from collections.abc import Mapping
from pathlib import Path

from agents.backend import AgentSpec
from agents.harness import ModelReply
from config.office_settings import AgentConfig, OfficeSettings, resolve_llm
from prompts.loader import load_prompt
from storage.office_db import OfficeDB
from storage.registry import LlmCallRecord

logger = logging.getLogger(__name__)


def build_agent_spec(
    agent_name: str,
    settings: OfficeSettings,
    env: Mapping[str, str] | None = None,
    db: OfficeDB | None = None,
) -> AgentSpec:
    """The agent ready to run, from its settings.

    A model or endpoint left on "default" becomes the account's one (``LLM_MODEL``, ``LLM_BASE_URL``
    in ``env``). The prompt is the configured file, then the version edited in the cockpit (``db``),
    then the file in ``prompts/``.
    """
    try:
        cfg = settings.get_agent(agent_name)
    except KeyError:
        logger.warning("Agent %s is not configured: using the default LLM settings", agent_name)
        cfg = AgentConfig()
    model, endpoint = resolve_llm(cfg, env)

    prompt = ""
    if cfg.system_prompt_path:
        try:
            prompt = Path(cfg.system_prompt_path).read_text(encoding="utf-8")
        except OSError as exc:
            logger.warning(
                "System prompt %s of %s unreadable (%s): using the stored prompt",
                cfg.system_prompt_path, agent_name, exc,
            )
    if not prompt:
        try:
            prompt, _ = load_prompt(agent_name, db=db)
        except FileNotFoundError as exc:
            logger.error("No system prompt for %s (%s): the agent runs without one", agent_name, exc)

    return AgentSpec(
        name=agent_name,
        role=agent_name,
        model=model,
        endpoint=endpoint,
        effort=cfg.effort,
        api_key_env=cfg.api_key_env or "",
        system_prompt=prompt,  # AgentSpec computes prompt_hash from it
    )


def llm_call_record(spec: AgentSpec, chat_id: int, reply: ModelReply, ts: str) -> LlmCallRecord:
    """The tokens and cost of one model reply, ready for the registry."""
    return LlmCallRecord(
        agent=spec.name,
        model=spec.model,
        tokens_in=reply.usage.prompt_tokens,
        tokens_out=reply.usage.completion_tokens,
        cost=reply.usage.cost or 0.0,
        duration_ms=reply.duration_ms,
        chat_id=chat_id,
        prompt_hash=spec.prompt_hash,
        ts=ts,
    )
