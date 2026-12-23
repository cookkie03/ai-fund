"""Versioned office settings store backed by OfficeDB, overriding office.toml defaults."""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Any

from config.defaults import BAR_TIMEFRAMES
from config.office_settings import OfficeSettings, load_office_settings

logger = logging.getLogger(__name__)

# Q (Luca): what is this settings schema for, and when is it used?
# A: it lists the settings a user can change from the cockpit, one row per setting. It is used when the
#    Settings page is drawn (section, label, description, unit, options) and when a change is saved
#    (type, min, max, options: see validate_partial). The key is a path inside OfficeSettings:
#    "retention.daily_prices_days" is settings.retention.daily_prices_days.
#    "apply" says when a change takes effect: "live" now, "restart" at the next account restart.
#    "capital" marks a setting that can move money and needs an explicit confirmation.
SETTINGS_SCHEMA: dict[str, dict[str, Any]] = {
    "max_parallel": {"type": "int", "min": 1, "max": 32, "apply": "live", "section": "market", "label": "Maximum concurrency", "description": "Maximum number of analysis cycles executed in parallel."},
    "approval_mode": {"type": "enum", "options": ["auto", "manual"], "apply": "restart", "section": "market", "label": "Approval mode", "description": "Automatic submission to the broker or manual approval request.", "capital": True},
    "db_size_alert_mb": {"type": "int", "min": 10, "max": 10000, "apply": "live", "section": "data", "label": "DB size alert threshold (MB)", "description": "Alert when the SQLite database exceeds this size."},
    "scheduled_task_min_days": {"type": "int", "min": 1, "max": 365, "apply": "live", "section": "market", "label": "Minimum days for Scheduled tasks", "description": "Limits in trading days for Scheduled tasks."},
    "scheduled_task_max_days": {"type": "int", "min": 1, "max": 365, "apply": "live", "section": "market", "label": "Maximum days for Scheduled tasks", "description": "Limits in trading days for Scheduled tasks."},
    "market.bar_timeframe": {"type": "enum", "options": list(BAR_TIMEFRAMES), "apply": "restart", "section": "market", "label": "Default timeframe", "description": "Chart default timeframe. Note: changing the timeframe requires care with the k coefficients."},
    "schedule.market_open": {"type": "time", "apply": "restart", "section": "market", "label": "Market open", "description": "US session opening time (HH:MM)."},
    "schedule.market_close": {"type": "time", "apply": "restart", "section": "market", "label": "Market close", "description": "US session closing time (HH:MM)."},
    "schedule.premarket_open": {"type": "time", "apply": "restart", "section": "market", "label": "Pre-market open", "description": "Pre-market opening time (HH:MM)."},
    "schedule.timezone": {"type": "string", "apply": "restart", "section": "market", "label": "Timezone", "description": "Reference timezone (e.g. America/New_York)."},
    "budgets.cycle_budget": {"type": "int", "min": 1, "max": 1000, "apply": "live", "section": "agents", "label": "Cycle budget", "description": "Budget for messages and subagent calls per cycle."},
    "budgets.market_analyst_activation_budget": {"type": "int", "min": 1, "max": 1000, "apply": "live", "section": "agents", "label": "Market Analyst budget", "description": "Budget per single Market Analyst activation."},
    # Q (Luca): what do all these retention rows define?
    # A: for how many days each kind of data keeps its full detail in the local database. After that daily
    #    bars become weekly, weekly bars monthly and hourly bars daily; news and LLM logs lose the long
    #    text and keep the summary (storage/retention.py).
    "retention.daily_prices_days": {"type": "int", "min": 1, "max": 7300, "apply": "live", "section": "data", "label": "Daily bar retention", "description": "Days of retention for daily bars."},
    "retention.weekly_prices_days": {"type": "int", "min": 1, "max": 7300, "apply": "live", "section": "data", "label": "Weekly bar retention", "description": "Days of retention for weekly bars."},
    "retention.hourly_bars_days": {"type": "int", "min": 1, "max": 365, "apply": "live", "section": "data", "label": "Hourly bar retention", "description": "Days of retention for hourly bars."},
    "retention.full_news_days": {"type": "int", "min": 1, "max": 365, "apply": "live", "section": "data", "label": "Full news retention", "description": "Days of retention for full news text."},
    "retention.llm_logs_days": {"type": "int", "min": 1, "max": 365, "apply": "live", "section": "data", "label": "LLM log retention", "description": "Days of retention for LLM prompts and responses."},
    "data.vendor.prices": {"type": "string", "apply": "restart", "section": "data", "label": "OHLCV price vendor", "description": "OpenBB vendor for price history (default yfinance, keyless)."},
    "data.vendor.fundamentals": {"type": "string", "apply": "restart", "section": "data", "label": "Fundamentals vendor", "description": "OpenBB vendor for the financial statements (default sec, keyless)."},
    "data.vendor.news": {"type": "string", "apply": "restart", "section": "data", "label": "News vendor", "description": "OpenBB vendor for news; leave 'alpaca' for Alpaca + RSS (default)."},
    "data.vendor.macro_calendar": {"type": "string", "apply": "restart", "section": "data", "label": "Macro calendar vendor", "description": "Vendors of the macro calendar, comma-separated and merged into one calendar: nasdaq, fred, bea, federal_reserve (keyless), fmp, tradingeconomics (with a key)."},
    "data.vendor.earnings_calendar": {"type": "string", "apply": "restart", "section": "data", "label": "Earnings calendar vendor", "description": "OpenBB vendor for the earnings calendar (default nasdaq, keyless)."},
    "data.vendor.macro_series": {"type": "string", "apply": "restart", "section": "data", "label": "Macro series vendor", "description": "OpenBB vendor for macroeconomic series. FRED is used automatically when the account has a fred_api_key, otherwise the keyless OECD / Federal Reserve / IMF fallbacks."},
    "data.vendor.fx": {"type": "string", "apply": "restart", "section": "data", "label": "FX rate vendor", "description": "OpenBB vendor for FX rates (default yfinance, keyless). Stored as macro series FX_EURUSD etc."},
    "data.vendor.insider": {"type": "string", "apply": "restart", "section": "data", "label": "Insider vendor", "description": "OpenBB vendor for insider trading (default sec, keyless)."},
    "data.vendor.ratios": {"type": "string", "apply": "restart", "section": "data", "label": "Ratios vendor", "description": "OpenBB vendor for fundamental ratios (default yfinance, keyless)."},
    "data.vendor.ratings": {"type": "string", "apply": "restart", "section": "data", "label": "Ratings vendor", "description": "OpenBB vendor for analyst ratings (default yfinance, keyless)."},
    "data.vendor.securities": {"type": "string", "apply": "restart", "section": "data", "label": "Securities vendor", "description": "OpenBB vendor for security identities (default yfinance, keyless)."},
    "data.vendor.sector_performance": {"type": "string", "apply": "restart", "section": "data", "label": "Sector performance vendor", "description": "OpenBB vendor for sector performance (default yfinance, keyless)."},
    # --- Alert rules (section "alerts", apply "live") ---
    "alerts.price.enabled": {"type": "int", "min": 0, "max": 1, "apply": "live", "section": "alerts", "label": "Price alerts enabled", "description": "Evaluates price alerts at every bar close on positions and watchlist."},
    "alerts.price.atr_k": {"type": "float", "min": 0.1, "max": 10.0, "apply": "live", "section": "alerts", "label": "Price alert ATR multiplier (k)", "description": "Movement >= k·ATR(14) from the previous close. Default 2.", "unit": "×ATR"},
    "alerts.price.volume_multiplier": {"type": "float", "min": 0.1, "max": 10.0, "apply": "live", "section": "alerts", "label": "Volume multiplier (m)", "description": "Volume >= m× average volume at the same time over N sessions. Default 2.", "unit": "×avg"},
    "alerts.price.volume_sessions": {"type": "int", "min": 1, "max": 252, "apply": "live", "section": "alerts", "label": "Volume sessions (N)", "description": "Number of sessions used for the average volume over the same time band. Default 20.", "unit": "sessions"},
    "alerts.price.level_distance_d": {"type": "float", "min": 0.0, "max": 5.0, "apply": "live", "section": "alerts", "label": "Level distance (d)", "description": "Price within d·ATR of stop loss, take profit or thesis level. Default 0,5.", "unit": "×ATR"},
    "alerts.price.gap_g": {"type": "float", "min": 0.0, "max": 10.0, "apply": "live", "section": "alerts", "label": "Opening gap (g)", "description": "Opening gap >= g·ATR. Default 1.", "unit": "×ATR"},
    "alerts.price.cooldown_hours": {"type": "int", "min": 0, "max": 168, "apply": "live", "section": "alerts", "label": "Cooldown (hours)", "description": "Minimum hours between two alerts on the same ticker. Default 3.", "unit": "hours"},
    "alerts.earnings.enabled": {"type": "int", "min": 0, "max": 1, "apply": "live", "section": "alerts", "label": "Earnings alerts enabled", "description": "Creates an alert for each position with earnings within N trading days."},
    "alerts.earnings.window_days": {"type": "int", "min": 1, "max": 30, "apply": "live", "section": "alerts", "label": "Earnings window (trading days)", "description": "Trading days within which the earnings alert triggers. Default 3.", "unit": "trading days"},
    "alerts.calendar.enabled": {"type": "int", "min": 0, "max": 1, "apply": "live", "section": "alerts", "label": "Macro calendar alerts enabled", "description": "Creates an alert for each calendar event in line with the filters, scheduled before the event."},
    "alerts.calendar.countries": {"type": "string", "apply": "live", "section": "alerts", "label": "Countries", "description": "Allowed countries, comma-separated. Default United States.", "default": "United States"},
    "alerts.calendar.importance_min": {"type": "enum", "options": ["low", "medium", "high"], "apply": "live", "section": "alerts", "label": "Minimum importance", "description": "Event importance threshold (when the vendor provides it). Default high."},
    "alerts.calendar.keywords": {"type": "string", "apply": "live", "section": "alerts", "label": "Keyword allowlist", "description": "Allowed keywords in the event name, comma-separated. Default CPI, FOMC, Fed, Nonfarm, Payrolls, GDP, PCE, Unemployment, Retail Sales, PPI, ISM."},
    "alerts.calendar.lead_minutes": {"type": "int", "min": 1, "max": 1440, "apply": "live", "section": "alerts", "label": "Lead time (minutes)", "description": "Minutes before the event to schedule the alert. Default 30.", "unit": "minutes"},
    # --- News settings (section "data", apply "live") ---
    "news.interval_minutes": {"type": "int", "min": 5, "max": 240, "apply": "live", "section": "data", "label": "News ingestion interval", "description": "Minutes between news ingestion runs. Default 15.", "unit": "minutes"},
}


class SettingsValidationError(ValueError):
    """A settings change that cannot be saved; ``reasons`` lists every problem found."""

    def __init__(self, reasons: list[str]) -> None:
        super().__init__("; ".join(reasons))
        self.reasons = reasons


def get_nested(obj: Any, path: str) -> Any:
    """The value at a dotted path: ``get_nested({"a": {"b": 1}}, "a.b")`` is 1."""
    parts = path.split(".")
    curr = obj
    for p in parts:
        if isinstance(curr, dict):
            curr = curr.get(p)
        else:
            curr = getattr(curr, p, None)
    return curr


def set_nested(d: dict[str, Any], path: str, value: Any) -> None:
    """Writes the value at a dotted path, creating the missing levels."""
    parts = path.split(".")
    curr = d
    for p in parts[:-1]:
        if p not in curr or not isinstance(curr[p], dict):
            curr[p] = {}
        curr = curr[p]
    curr[parts[-1]] = value


def _check_value(key: str, raw: Any) -> Any:
    """The value ready to be saved, or a ValueError that says what is wrong with it."""
    meta = SETTINGS_SCHEMA[key]
    kind = meta["type"]
    if kind in ("int", "float"):
        try:
            value = int(raw) if kind == "int" else float(raw)
        except (TypeError, ValueError):
            raise ValueError(f"must be {'an integer' if kind == 'int' else 'a number'} ({raw!r})") from None
        # Written as "not inside" so that NaN, which is never inside a range, is refused too.
        if "min" in meta and not value >= meta["min"]:
            raise ValueError(f"{value} below the minimum ({meta['min']})")
        if "max" in meta and not value <= meta["max"]:
            raise ValueError(f"{value} above the maximum ({meta['max']})")
        return value
    if kind == "enum":
        if raw not in meta["options"]:
            raise ValueError(f"invalid value {raw!r}, allowed {meta['options']}")
        return raw
    # Text: "string" and "time".
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("invalid string")
    text = raw.strip()
    if kind == "time":
        try:
            datetime.strptime(text, "%H:%M")
        except ValueError:
            raise ValueError(f"must be a time like 09:30 ({raw!r})") from None
    return text


class SettingsStore:
    """The office settings in use: the defaults plus the changes saved from the cockpit.

    Every save adds a numbered version to the database, so a change can be read back and undone.
    """

    def __init__(self, db: Any, default_settings: OfficeSettings | None = None) -> None:
        self.db = db
        self.base_settings = default_settings or load_office_settings()

    def latest_version_row(self) -> dict[str, Any] | None:
        """The last saved version, or None when nothing was ever changed."""
        if hasattr(self.db, "latest_settings_version"):
            return self.db.latest_settings_version()
        return None

    def active_dict(self) -> dict[str, Any]:
        """Defaults with the saved changes on top, as a nested dictionary."""
        base = self.base_settings.model_dump()
        row = self.latest_version_row()
        if row and row.get("after_json"):
            try:
                overrides = json.loads(row["after_json"])
                for k, v in overrides.items():
                    if k.startswith("agents.") and k.endswith(".daily_budget_usd"):
                        k = k.removesuffix("_usd")  # rows saved before the key was mapped
                    set_nested(base, k, v)
            except Exception as err:
                logger.warning("Settings overrides unreadable, using the defaults: %s", err)
        return base

    def active_settings(self) -> OfficeSettings:
        """The same as ``active_dict``, as the typed object the rest of the code uses."""
        return OfficeSettings.model_validate(self.active_dict())

    # Q (Luca): what is "partial", where does it come from, and what is validate_partial for?
    # A: "partial" is the set of settings being changed, not all of them; it comes from the Save button of
    #    the Settings page. validate_partial refuses a wrong value before it reaches the database.
    def validate_partial(self, partial: dict[str, Any]) -> dict[str, Any]:
        """Checks a change before it is saved and returns it with clean values.

            {"max_parallel": "4"}   -> returns {"max_parallel": 4}
            {"max_parallel": 999}   -> raises SettingsValidationError: above the maximum (32)

        Nothing is saved when one value is wrong, and the error lists every wrong value.
        """
        reasons: list[str] = []
        clean: dict[str, Any] = {}
        if not partial:
            raise SettingsValidationError(["No setting to modify"])
        for k, raw in partial.items():
            if k not in SETTINGS_SCHEMA and not k.startswith("agents."):
                reasons.append(f"Unknown setting: {k}")
                continue
            if k.startswith("agents."):
                # agents.<id>.model, endpoint, effort, daily_budget_usd
                parts = k.split(".")
                if len(parts) != 3 or parts[2] not in ("model", "endpoint", "effort", "daily_budget_usd"):
                    reasons.append(f"Invalid agent setting: {k}")
                    continue
                if parts[2] == "daily_budget_usd":
                    # The UI speaks USD; AgentConfig stores it as daily_budget.
                    k = f"agents.{parts[1]}.daily_budget"
                clean[k] = raw
                continue

            try:
                clean[k] = _check_value(k, raw)
            except ValueError as err:
                reasons.append(f"{k}: {err}")

        if reasons:
            raise SettingsValidationError(reasons)
        return clean

    def preview(self, partial: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
        """Shows what a change would do without saving it: old and new values, plus warnings.

        The cockpit calls it before the confirmation window.
        """
        clean = self.validate_partial(partial)
        current = self.active_dict()
        changes = []
        warnings = []
        for k, new_val in clean.items():
            old_val = get_nested(current, k)
            if old_val != new_val:
                meta = SETTINGS_SCHEMA.get(k, {"apply": "live", "label": k})
                apply_mode = meta.get("apply", "live")
                changes.append({
                    "key": k,
                    "old": old_val,
                    "new": new_val,
                    "apply": apply_mode,
                    "ok": True,
                    "reason": None,
                })
                if k == "market.bar_timeframe":
                    warnings.append("Caution: changing the timeframe requires care with the k coefficients.")
        return changes, warnings

    def update(self, partial: dict[str, Any], reason: str, actor: str) -> dict[str, Any]:
        """Saves a change as a new version, with who made it and why."""
        clean = self.validate_partial(partial)
        if not reason or not reason.strip():
            raise SettingsValidationError(["The reason is required"])
        current_dict = self.active_dict()
        row = self.latest_version_row()

        before_subset: dict[str, Any] = {}
        after_overrides: dict[str, Any] = json.loads(row["after_json"]) if (row and row.get("after_json")) else {}

        changed = {}
        for k, v in clean.items():
            old_v = get_nested(current_dict, k)
            if old_v != v:
                before_subset[k] = old_v
                after_overrides[k] = v
                changed[k] = v

        if not changed:
            raise SettingsValidationError(["No difference from the active settings"])

        new_version = self._save_version(before_subset, after_overrides, reason.strip(), list(changed), actor)

        return {
            "version": new_version,
            "updated_ts": row.get("ts") if row else None,
            "keys": list(changed.keys()),
        }

    def _save_version(
        self, before: dict[str, Any], after: dict[str, Any], reason: str, keys: list[str], actor: str
    ) -> int:
        """Writes one version row and its ``settings.updated`` event; returns the version number."""
        version = self.db.insert_settings_version(actor=actor, reason=reason, before=before, after=after)
        event_log = getattr(self.db, "event_log", None)
        if event_log is not None:
            event_log.append(
                type="settings.updated",
                subject=f"settings:{version}",
                payload={"version": version, "updated_by": actor, "reason": reason, "keys": keys},
                actor=actor,
            )
        return version

    def restore(self, version: int, reason: str, actor: str) -> dict[str, Any]:
        """Goes back to the settings of an old version.

        The old version is copied into a new one: the history is never rewritten.
        """
        if not reason or not reason.strip():
            raise SettingsValidationError(["The reason is required"])
        versions = self.db.list_settings_versions(limit=200)
        target = next((v for v in versions if int(v["version"]) == version), None)
        if not target:
            raise SettingsValidationError([f"Settings version {version} not found"])
        after_json = target["after_json"]
        overrides = json.loads(after_json)
        # Apply as a new version restoring those overrides
        current_dict = self.active_dict()
        before_subset = {k: get_nested(current_dict, k) for k in overrides}
        new_version = self._save_version(
            before_subset, overrides, f"Restore v{version}: {reason.strip()}", list(overrides), actor
        )
        return {"version": new_version}


def settings_history(db: Any, limit: int = 50) -> list[dict[str, Any]]:
    """Settings versions, newest first, each with the per-key changes it made."""
    out = []
    for r in db.list_settings_versions(limit=limit):
        before = json.loads(r["before_json"])
        after = json.loads(r["after_json"])
        changes = [{"key": k, "old": before.get(k), "new": after.get(k)} for k in before.keys() | after.keys()]
        out.append({
            "version": int(r["version"]),
            "ts": r["ts"],
            "actor": r["actor"],
            "reason": r["reason"],
            "changes": changes,
        })
    return out
