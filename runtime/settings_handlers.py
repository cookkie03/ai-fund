"""Command handlers for settings, prompts, secrets, and backups."""

from __future__ import annotations

import json
import logging
import os
from typing import Any

from config.settings_store import SettingsStore, SettingsValidationError
from prompts.loader import compute_prompt_diff, normalize_agent_name
from runtime.commands import (
    BackupDB,
    ClearSecret,
    CommandResult,
    RestorePrompt,
    RestoreSettings,
    SetSecret,
    TestConnection,
    UpdatePrompt,
    UpdateSettings,
)
from storage.backup import create_db_backup
from storage.secrets import KNOWN_SECRETS, SecretsManager

logger = logging.getLogger(__name__)


def _apply_live_news_interval(ctx: Any) -> None:
    """Keep the registered ingestion job in step with a live settings change."""
    runtime = getattr(ctx, "runtime", None)
    scheduler = getattr(runtime, "scheduler", None)
    if scheduler is None:
        return
    from datetime import timedelta

    minutes = int(getattr(ctx.office.settings.news, "interval_minutes", 15))
    updated = False
    for job in getattr(scheduler, "jobs", []):
        if getattr(job, "name", "") == "news_ingestion":
            job.interval = timedelta(minutes=minutes)
            updated = True
    if updated:
        wake = getattr(scheduler, "wake", None)
        if callable(wake):
            wake()


def handle_update_settings(ctx: Any, cmd: UpdateSettings, actor: str) -> CommandResult:
    store = SettingsStore(ctx.office.db, ctx.office.factory_settings)
    if cmd.dry_run:
        try:
            changes, warnings = store.preview(cmd.changes)
            return CommandResult(ok=True, data={"changes": changes, "warnings": warnings})
        except SettingsValidationError as exc:
            return CommandResult(ok=False, reasons=exc.reasons)

    if "approval_mode" in cmd.changes and not cmd.confirm:
        return CommandResult(ok=False, reasons=["approval_mode requires confirm: true (capital action)"])

    try:
        with ctx.office.db.transaction():
            res = store.update(cmd.changes, cmd.reason, actor)
            ctx.office.settings = store.active_settings()
        _apply_live_news_interval(ctx)
        return CommandResult(ok=True, data=res)
    except SettingsValidationError as exc:
        return CommandResult(ok=False, reasons=exc.reasons)


def handle_restore_settings(ctx: Any, cmd: RestoreSettings, actor: str) -> CommandResult:
    store = SettingsStore(ctx.office.db, ctx.office.factory_settings)
    versions = ctx.office.db.list_settings_versions(limit=200)
    target = next((v for v in versions if int(v["version"]) == cmd.version), None)
    if target and "approval_mode" in json.loads(target["after_json"]) and not cmd.confirm:
        return CommandResult(ok=False, reasons=["The restore touches approval_mode and requires confirm: true (capital action)"])
    try:
        with ctx.office.db.transaction():
            res = store.restore(cmd.version, cmd.reason, actor)
            ctx.office.settings = store.active_settings()
        _apply_live_news_interval(ctx)
        return CommandResult(ok=True, data=res)
    except SettingsValidationError as exc:
        return CommandResult(ok=False, reasons=exc.reasons)


def handle_update_prompt(ctx: Any, cmd: UpdatePrompt, actor: str) -> CommandResult:
    canonical = normalize_agent_name(cmd.agent)
    from prompts.loader import load_prompt
    try:
        old_text, _, _, _ = load_prompt(canonical, db=None)
    except Exception as err:
        logger.warning("Previous prompt unreadable, diffing against empty text: %s", err)
        old_text = ""

    if cmd.dry_run:
        diff = compute_prompt_diff(old_text, cmd.text)
        return CommandResult(ok=True, data={"agent": canonical, "diff": diff, "chars": len(cmd.text)})

    if not cmd.reason or not cmd.reason.strip():
        return CommandResult(ok=False, reasons=["The reason is required"])

    with ctx.office.db.transaction():
        version, chars = ctx.office.db.insert_prompt_version(
            agent=canonical,
            actor=actor,
            reason=cmd.reason.strip(),
            text=cmd.text,
        )
        if hasattr(ctx, "event_log") and ctx.event_log is not None:
            ctx.event_log.append(
                type="prompt.updated",
                subject=f"prompt:{canonical}:{version}",
                payload={"agent": canonical, "version": version, "updated_by": actor, "reason": cmd.reason.strip()},
                actor=actor,
            )
    return CommandResult(ok=True, data={"agent": canonical, "version": version, "chars": chars})


def handle_restore_prompt(ctx: Any, cmd: RestorePrompt, actor: str) -> CommandResult:
    canonical = normalize_agent_name(cmd.agent)
    if not cmd.reason or not cmd.reason.strip():
        return CommandResult(ok=False, reasons=["The reason is required"])
    versions = ctx.office.db.list_prompt_versions(canonical, limit=200)
    target = next((v for v in versions if int(v["version"]) == cmd.version), None)
    if not target:
        return CommandResult(ok=False, reasons=[f"Prompt version {cmd.version} not found for {canonical}"])

    with ctx.office.db.transaction():
        version, chars = ctx.office.db.insert_prompt_version(
            agent=canonical,
            actor=actor,
            reason=f"Restore v{cmd.version}: {cmd.reason.strip()}",
            text=target["text"],
        )
        if hasattr(ctx, "event_log") and ctx.event_log is not None:
            ctx.event_log.append(
                type="prompt.updated",
                subject=f"prompt:{canonical}:{version}",
                payload={"agent": canonical, "version": version, "updated_by": actor, "reason": cmd.reason.strip()},
                actor=actor,
            )
    return CommandResult(ok=True, data={"agent": canonical, "version": version, "chars": chars})


def handle_set_secret(ctx: Any, cmd: SetSecret, actor: str) -> CommandResult:
    manager = SecretsManager()
    if cmd.name in ("ALPACA_API_KEY", "ALPACA_SECRET_KEY") and not cmd.confirm:
        return CommandResult(ok=False, reasons=["Broker keys require confirm: true"])

    try:
        res = manager.set(cmd.name, cmd.value, actor, cmd.reason)
        with ctx.office.db.transaction():
            if hasattr(ctx, "event_log") and ctx.event_log is not None:
                ctx.event_log.append(
                    type="secret.updated",
                    subject=f"secret:{cmd.name}",
                    payload={"name": cmd.name, "set": True, "updated_by": actor},
                    actor=actor,
                )
        # The engine reads secrets when it starts: a new key takes effect after a restart.
        return CommandResult(ok=True, data={**res, "apply": "restart"})
    except Exception as exc:
        return CommandResult(ok=False, reasons=[str(exc)])


def handle_clear_secret(ctx: Any, cmd: ClearSecret, actor: str) -> CommandResult:
    if not cmd.confirm:
        return CommandResult(ok=False, reasons=["clear_secret requires confirm: true"])
    manager = SecretsManager()
    try:
        manager.clear(cmd.name, actor, cmd.reason)
        with ctx.office.db.transaction():
            if hasattr(ctx, "event_log") and ctx.event_log is not None:
                ctx.event_log.append(
                    type="secret.updated",
                    subject=f"secret:{cmd.name}",
                    payload={"name": cmd.name, "set": False, "updated_by": actor},
                    actor=actor,
                )
        return CommandResult(ok=True, data={"name": cmd.name, "set": False, "apply": "restart"})
    except Exception as exc:
        return CommandResult(ok=False, reasons=[str(exc)])


def handle_test_connection(ctx: Any, cmd: TestConnection, actor: str) -> CommandResult:
    manager = SecretsManager()
    target = cmd.target.lower()
    ok = True
    detail = "Connection succeeded (mock/simulated)"

    env = getattr(ctx, "env", None) or os.environ

    if target == "llm":
        key = manager.get("LLM_API_KEY", env=env)
        if not key:
            ok = False
            detail = "LLM_API_KEY not set"
        else:
            detail = "LLM key configured"
            base_url = env.get("LLM_BASE_URL", "").strip()
            if base_url:
                try:
                    import httpx

                    with httpx.Client(timeout=5.0) as client:
                        resp = client.get(
                            f"{base_url.rstrip('/')}/models",
                            headers={"Authorization": f"Bearer {key}"},
                        )
                    if resp.is_success:
                        detail = "LLM endpoint reached"
                    else:
                        detail = f"LLM endpoint HTTP {resp.status_code}"
                except Exception as err:  # network may be unavailable; key presence is the gate
                    logger.info("LLM endpoint unreachable: %s", err)
                    detail = "LLM key configured, endpoint unreachable"
    elif target == "alpaca":
        k1 = manager.get("ALPACA_API_KEY", env=env)
        k2 = manager.get("ALPACA_SECRET_KEY", env=env)
        if not k1 or not k2:
            ok = False
            detail = "Incomplete Alpaca key pair"

    for name in KNOWN_SECRETS:
        if target in name.lower() or (target == "alpaca" and "ALPACA" in name):
            manager.record_test(name, ok, detail)

    return CommandResult(ok=True, data={"target": target, "ok": ok, "detail": detail})


def handle_backup_db(ctx: Any, cmd: BackupDB, actor: str) -> CommandResult:
    try:
        res = create_db_backup(ctx.office.db)
        with ctx.office.db.transaction():
            if hasattr(ctx, "event_log") and ctx.event_log is not None:
                ctx.event_log.append(
                    type="health.changed",
                    subject="backup",
                    payload={"name": res["name"], "size_bytes": res["size_bytes"]},
                    actor=actor,
                )
        return CommandResult(ok=True, data=res)
    except Exception as exc:
        return CommandResult(ok=False, reasons=[str(exc)])
