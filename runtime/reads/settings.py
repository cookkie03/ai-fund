"""Settings, agent configs and prompts, secrets status, backups, extractors and runtime health."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from config.office_settings import OfficeSettings, resolve_agent_llm
from config.settings_store import SETTINGS_SCHEMA, SettingsStore, get_nested, settings_history
from data.openbb_gateway import openbb_credential_configured
from prompts.loader import normalize_agent_name
from storage.secrets import SecretsManager

if TYPE_CHECKING:
    pass

logger = logging.getLogger(__name__)


class SettingsReads:
    """Settings, agent configs and prompts, secrets status, backups, extractors and runtime health."""

    def settings(self) -> dict[str, Any]:
        office = getattr(self._runtime, "office", None)
        base = office.factory_settings if office else OfficeSettings()
        db = office.db if office else self._with_conn(lambda c: c)
        store = SettingsStore(db, base)
        active_d = store.active_dict()
        running = self._runtime.settings_at_start if office else base
        row = db.latest_settings_version() if hasattr(db, "latest_settings_version") else None
        
        overridden_keys = set()
        if row and row.get("after_json"):
            try:
                overridden_keys = set(json.loads(row["after_json"]).keys())
            except (ValueError, TypeError) as err:
                logger.warning("Settings version after_json unreadable: %s", err)

        sections_map = {
            "market": {"id": "market", "title": "Market and hours", "items": []},
            "agents": {"id": "agents", "title": "Agents", "items": []},
            "data": {"id": "data", "title": "Data and storage", "items": []},
        }

        for k, meta in SETTINGS_SCHEMA.items():
            sec = meta.get("section", "market")
            val = get_nested(active_d, k)
            default_val = get_nested(base.model_dump(), k)
            if sec not in sections_map:
                sections_map[sec] = {"id": sec, "title": sec.capitalize(), "items": []}
            sections_map[sec]["items"].append({
                "key": k,
                "label": meta["label"],
                "description": meta["description"],
                "type": meta["type"],
                "value": val,
                "default": default_val,
                "min": meta.get("min"),
                "max": meta.get("max"),
                "options": meta.get("options"),
                "unit": meta.get("unit"),
                "apply": meta["apply"],
                "capital": bool(meta.get("capital", False)),
                "overridden": k in overridden_keys,
            })

        # --- Per-agent LLM settings (section "agents") ---
        if office:
            env_map = getattr(self._runtime, "env", None) or {}
            agent_meta = {
                "model": {
                    "label": "Model",
                    "description": "Agent LLM model. 'default' uses the account's default endpoint.",
                    "type": "string",
                },
                "endpoint": {
                    "label": "Endpoint",
                    "description": "Agent LLM endpoint. 'default' uses the account's default endpoint.",
                    "type": "string",
                },
                "effort": {
                    "label": "Effort",
                    "description": "Agent's reasoning level.",
                    "type": "enum",
                    "options": ["low", "medium", "high"],
                },
                "daily_budget_usd": {
                    "label": "Daily budget (USD)",
                    "description": "Maximum daily budget in dollars for the agent's LLM calls.",
                    "type": "float",
                    "unit": "$",
                },
            }
            for agent_name, cfg in office.settings.agents.items():
                resolved_model, resolved_endpoint = resolve_agent_llm(
                    office.settings, agent_name, env_map
                )
                agent_items = {
                    f"agents.{agent_name}.model": {
                        "key": f"agents.{agent_name}.model",
                        "label": agent_meta["model"]["label"],
                        "description": agent_meta["model"]["description"],
                        "type": "string",
                        "value": cfg.model or "default",
                        "default": "default",
                        "min": None,
                        "max": None,
                        "options": None,
                        "unit": None,
                        "apply": "restart",
                        "capital": False,
                        "overridden": f"agents.{agent_name}.model" in overridden_keys,
                        "resolved": f"{resolved_model} @ {resolved_endpoint}" if resolved_model and resolved_endpoint else resolved_model or resolved_endpoint or "—",
                    },
                    f"agents.{agent_name}.endpoint": {
                        "key": f"agents.{agent_name}.endpoint",
                        "label": agent_meta["endpoint"]["label"],
                        "description": agent_meta["endpoint"]["description"],
                        "type": "string",
                        "value": cfg.endpoint or "default",
                        "default": "default",
                        "min": None,
                        "max": None,
                        "options": None,
                        "unit": None,
                        "apply": "restart",
                        "capital": False,
                        "overridden": f"agents.{agent_name}.endpoint" in overridden_keys,
                        "resolved": f"{resolved_model} @ {resolved_endpoint}" if resolved_model and resolved_endpoint else resolved_model or resolved_endpoint or "—",
                    },
                    f"agents.{agent_name}.effort": {
                        "key": f"agents.{agent_name}.effort",
                        "label": agent_meta["effort"]["label"],
                        "description": agent_meta["effort"]["description"],
                        "type": "enum",
                        "value": cfg.effort,
                        "default": base.agents[agent_name].effort if agent_name in base.agents else cfg.effort,
                        "min": None,
                        "max": None,
                        "options": ["low", "medium", "high"],
                        "unit": None,
                        "apply": "live",
                        "capital": False,
                        "overridden": f"agents.{agent_name}.effort" in overridden_keys,
                        "resolved": None,
                    },
                    f"agents.{agent_name}.daily_budget_usd": {
                        "key": f"agents.{agent_name}.daily_budget_usd",
                        "label": agent_meta["daily_budget_usd"]["label"],
                        "description": agent_meta["daily_budget_usd"]["description"],
                        "type": "float",
                        "value": cfg.daily_budget if cfg.daily_budget is not None else "",
                        "default": "",
                        "min": None,
                        "max": None,
                        "options": None,
                        "unit": "$",
                        "apply": "live",
                        "capital": False,
                        "overridden": f"agents.{agent_name}.daily_budget_usd" in overridden_keys,
                        "resolved": None,
                    },
                }
                for _key, item in agent_items.items():
                    sections_map["agents"]["items"].append(item)

        return {
            "version": int(row["version"]) if row else 0,
            "updated_ts": row.get("ts") if row else None,
            "updated_by": row.get("actor") if row else None,
            "pending_restart": [
                key for key, meta in SETTINGS_SCHEMA.items()
                if meta["apply"] == "restart" and get_nested(active_d, key) != get_nested(running, key)
            ],
            "sections": list(sections_map.values()),
        }

    def data_catalog(self) -> dict[str, Any]:
        """OpenBB catalog with, per vendor, boolean of configured credentials.

        Never exposes credential values.
        """
        try:
            from openbb import obb
        except ImportError:
            return {"vendors": [], "commands": [], "domains": {}, "credentials_set": {}}

        from data.openbb_catalog import catalog_to_dict, load_openbb_catalog

        catalog = load_openbb_catalog(obb)
        data = catalog_to_dict(catalog)
        credentials_set: dict[str, bool] = {}
        for vendor in data["vendors"]:
            credentials_set[vendor["name"]] = all(
                openbb_credential_configured(field) for field in vendor["credentials"]
            )
        data["credentials_set"] = credentials_set
        return data

    def settings_history(self, limit: int = 50) -> list[dict[str, Any]]:
        office = getattr(self._runtime, "office", None)
        db = office.db if office else self._with_conn(lambda c: c)
        if not hasattr(db, "list_settings_versions"):
            return []
        return settings_history(db, limit=limit)

    def agent_configs(self) -> list[dict[str, Any]]:
        office = getattr(self._runtime, "office", None)
        settings = office.settings if office else OfficeSettings()
        db = office.db if office else None
        env_map = getattr(self._runtime, "env", None) or {}
        today_str = datetime.now(UTC).strftime("%Y-%m-%d")
        out = []
        for agent_name, cfg in settings.agents.items():
            today_cost = 0.0
            prompt_version = 0
            prompt_updated_ts = None
            if db:
                try:
                    c_row = db.connection.execute(
                        "SELECT SUM(cost) FROM llm_calls WHERE agent = ? AND ts LIKE ?",
                        (agent_name, f"{today_str}%")
                    ).fetchone()
                    if c_row and c_row[0]:
                        today_cost = float(c_row[0])
                except Exception as err:
                    logger.warning("Agent cost of today unreadable: %s", err)
                try:
                    p_row = db.latest_prompt_version(agent_name)
                    if p_row:
                        prompt_version = int(p_row["version"])
                        prompt_updated_ts = p_row["ts"]
                except Exception as err:
                    logger.warning("Agent prompt version unreadable: %s", err)

            resolved_model, resolved_endpoint = resolve_agent_llm(settings, agent_name, env_map)

            out.append({
                "agent": agent_name,
                "role": agent_name,
                "model": cfg.model,
                "endpoint": cfg.endpoint,
                "resolved_model": resolved_model,
                "resolved_endpoint": resolved_endpoint,
                "effort": cfg.effort,
                "daily_budget_usd": cfg.daily_budget,
                "today_cost": today_cost,
                "prompt_version": prompt_version,
                "prompt_updated_ts": prompt_updated_ts,
            })
        return out

    def prompt(self, agent: str) -> dict[str, Any]:
        office = getattr(self._runtime, "office", None)
        db = office.db if office else None
        canonical = normalize_agent_name(agent)
        from prompts.loader import load_prompt_full
        text, _, version, is_default = load_prompt_full(canonical, db=db)
        updated_ts = None
        updated_by = None
        reason = "Default file prompt"
        if not is_default and db:
            row = db.latest_prompt_version(canonical)
            if row:
                updated_ts = row["ts"]
                updated_by = row["actor"]
                reason = row["reason"]

        return {
            "agent": canonical,
            "version": version,
            "text": text,
            "updated_ts": updated_ts,
            "updated_by": updated_by,
            "reason": reason,
            "is_default": is_default,
        }

    def prompt_history(self, agent: str, limit: int = 50) -> list[dict[str, Any]]:
        office = getattr(self._runtime, "office", None)
        db = office.db if office else None
        canonical = normalize_agent_name(agent)
        if not db or not hasattr(db, "list_prompt_versions"):
            return []
        rows = db.list_prompt_versions(canonical, limit=limit)
        return [
            {
                "version": int(r["version"]),
                "ts": r["ts"],
                "actor": r["actor"],
                "reason": r["reason"],
                "chars": int(r["chars"]),
            }
            for r in rows
        ]

    def secrets(self) -> list[dict[str, Any]]:
        manager = SecretsManager()
        return manager.list_secrets()

