"""Builds what an agent needs to run: model, endpoint, effort and system prompt."""

from __future__ import annotations

from collections.abc import Mapping

from agents.backend import AgentSpec
from config.office_settings import OfficeSettings, resolve_agent_llm
from prompts.loader import load_prompt
from storage.office_db import OfficeDB


def build_agent_spec(
    agent_name: str,
    settings: OfficeSettings,
    env: Mapping[str, str] | None = None,
    db: OfficeDB | None = None,
) -> AgentSpec:
    """Build a fully-populated AgentSpec for an agent using load_prompt.

    ``model``/``endpoint`` equal to ``"default"`` (or empty) resolve to the
    account default endpoint's model/base_url via ``resolve_agent_llm``;
    explicit values are kept unchanged. With ``db``, a prompt edited in the cockpit wins
    over the file in ``prompts/``.
    """
    cfg = settings.get_agent(agent_name)
    resolved_model, resolved_endpoint = resolve_agent_llm(settings, agent_name, env)
    try:
        prompt_text, prompt_hash = load_prompt(agent_name, db=db)
    except FileNotFoundError:
        prompt_text, prompt_hash = "", ""
    return AgentSpec(
        name=agent_name,
        role=agent_name,
        model=resolved_model,
        endpoint=resolved_endpoint,
        effort=cfg.effort,
        api_key_env=cfg.api_key_env,
        system_prompt=prompt_text,
        prompt_hash=prompt_hash,
    )
