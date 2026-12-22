"""Risk Gate limits versioned in the DB.

`office.toml` remains the initial default (version 0, virtual). Every change from the cockpit creates a
new version in `risk_limits_versions` with actor, reason, before and after. The Risk Gate reads the
active version at every evaluation via `active_gate_limits`, never a copy taken at startup.

In addition to the numeric thresholds (`LIMIT_FIELDS`), every version keeps an `enabled` flag per guard
(keys `rule.<name>.enabled`, collected in `RULE_FIELDS`). Versions without flags are read as enabled
(missing flag = enabled). `guard_system_halt` has no flag: it is always on (emergency stop).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from execution.risk_gate import RiskGateLimits

if TYPE_CHECKING:
    from storage.office_db import OfficeDB

# API name -> (RiskGateLimits attribute, type)
LIMIT_FIELDS: dict[str, tuple[str, type]] = {
    "max_risk_per_trade_fraction": ("max_risk_per_trade", float),
    "max_position_fraction": ("max_position_size", float),
    "max_sector_fraction": ("max_sector_exposure", float),
    "max_open_positions": ("max_open_positions", int),
    "min_cash_reserve_fraction": ("min_cash_reserve", float),
    "min_risk_reward_ratio": ("min_risk_reward", float),
    "earnings_embargo_days": ("earnings_blackout_trading_days", int),
}

# Prudent bounds allowed for changes from the cockpit (min, max included).
BOUNDS: dict[str, tuple[float, float]] = {
    "max_risk_per_trade_fraction": (0.001, 0.05),
    "max_position_fraction": (0.01, 0.25),
    "max_sector_fraction": (0.05, 0.60),
    "max_open_positions": (1, 100),
    "min_cash_reserve_fraction": (0.0, 0.50),
    "min_risk_reward_ratio": (1.0, 10.0),
    "earnings_embargo_days": (0, 10),
}

# API key -> key read on RiskGateContext.enabled. One per guard; system_halt is excluded
# (always on, locked in the UI).
RULE_FIELDS: dict[str, str] = {
    "rule.no_short.enabled": "rule.no_short.enabled",
    "rule.earnings_embargo.enabled": "rule.earnings_embargo.enabled",
    "rule.max_open_positions.enabled": "rule.max_open_positions.enabled",
    "rule.risk_per_trade.enabled": "rule.risk_per_trade.enabled",
    "rule.position_size.enabled": "rule.position_size.enabled",
    "rule.sector_exposure.enabled": "rule.sector_exposure.enabled",
    "rule.cash_reserve.enabled": "rule.cash_reserve.enabled",
    "rule.risk_reward.enabled": "rule.risk_reward.enabled",
}


def rule_defaults() -> dict[str, bool]:
    """Every guard starts enabled; versions without flags are read as enabled."""
    return {key: True for key in RULE_FIELDS}

# Human-readable description of every rule, with the thresholds it is made of (empty for pure
# on/off rules). `locked` prevents turning it off (system_halt).
RULE_METADATA: dict[str, dict[str, Any]] = {
    "rule.no_short.enabled": {
        "label": "No short",
        "description": "Blocks short sales: a sell needs an open position with enough shares.",
        "thresholds": [],
        "locked": False,
    },
    "rule.earnings_embargo.enabled": {
        "label": "Earnings embargo",
        "description": "Blocks new buys in the trading days before an earnings release. 0 days turns it off.",
        "thresholds": ["earnings_embargo_days"],
        "locked": False,
    },
    "rule.max_open_positions.enabled": {
        "label": "Max open positions",
        "description": "Caps how many positions can be open at the same time.",
        "thresholds": ["max_open_positions"],
        "locked": False,
    },
    "rule.risk_per_trade.enabled": {
        "label": "Risk per trade",
        "description": "Maximum loss accepted on a single trade, as a share of equity.",
        "thresholds": ["max_risk_per_trade_fraction"],
        "locked": False,
    },
    "rule.position_size.enabled": {
        "label": "Max position size",
        "description": "Maximum weight of a single position, as a share of equity.",
        "thresholds": ["max_position_fraction"],
        "locked": False,
    },
    "rule.sector_exposure.enabled": {
        "label": "Max sector exposure",
        "description": "Maximum exposure to a single sector, as a share of equity.",
        "thresholds": ["max_sector_fraction"],
        "locked": False,
    },
    "rule.cash_reserve.enabled": {
        "label": "Cash reserve",
        "description": "Minimum cash left after the order, as a share of equity.",
        "thresholds": ["min_cash_reserve_fraction"],
        "locked": False,
    },
    "rule.risk_reward.enabled": {
        "label": "Risk / reward",
        "description": "Minimum ratio between potential gain and risk on a trade.",
        "thresholds": ["min_risk_reward_ratio"],
        "locked": False,
    },
    "rule.system_halt.enabled": {
        "label": "System halt",
        "description": "Emergency stop: blocks every order while active. Always on, cannot be disabled.",
        "thresholds": [],
        "locked": True,
    },
}

# Step and unit of measure for every numeric threshold, used by the frontend for inputs.
THRESHOLD_META: dict[str, dict[str, Any]] = {
    "max_risk_per_trade_fraction": {"step": 0.001, "unit": "fraction"},
    "max_position_fraction": {"step": 0.001, "unit": "fraction"},
    "max_sector_fraction": {"step": 0.001, "unit": "fraction"},
    "max_open_positions": {"step": 1, "unit": "count"},
    "min_cash_reserve_fraction": {"step": 0.001, "unit": "fraction"},
    "min_risk_reward_ratio": {"step": 0.1, "unit": "ratio"},
    "earnings_embargo_days": {"step": 1, "unit": "days"},
}


class LimitsValidationError(ValueError):
    """Values outside bounds or unknown fields; `reasons` lists every violation."""

    def __init__(self, reasons: list[str]) -> None:
        super().__init__("; ".join(reasons))
        self.reasons = reasons


@dataclass(frozen=True)
class ActiveLimits:
    version: int
    updated_ts: str | None
    updated_by: str | None
    limits: dict[str, Any]


def defaults_from_settings(settings_limits: Any) -> dict[str, Any]:
    """Numeric thresholds from office.toml, plus the flags of all rules (default enabled)."""
    limits = {name: typ(getattr(settings_limits, name)) for name, (_, typ) in LIMIT_FIELDS.items()}
    limits.update(rule_defaults())
    return limits


def bounds_payload() -> dict[str, dict[str, float]]:
    return {name: {"min": lo, "max": hi} for name, (lo, hi) in BOUNDS.items()}


def validate_partial(partial: dict[str, Any]) -> dict[str, Any]:
    """Validates and normalizes a partial update (thresholds or enabled flags); raises LimitsValidationError."""
    reasons: list[str] = []
    clean: dict[str, Any] = {}
    if not partial:
        raise LimitsValidationError(["No limits to change"])
    for name, raw in partial.items():
        if name in RULE_FIELDS:
            if not isinstance(raw, bool):
                reasons.append(f"{name}: must be true/false ({raw!r})")
                continue
            clean[name] = raw
            continue
        if name not in LIMIT_FIELDS:
            reasons.append(f"Unknown limit: {name}")
            continue
        typ = LIMIT_FIELDS[name][1]
        lo, hi = BOUNDS[name]
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            reasons.append(f"{name}: non-numeric value ({raw!r})")
            continue
        if typ is int and float(raw) != int(raw):
            reasons.append(f"{name}: must be an integer ({raw!r})")
            continue
        value = typ(raw)
        if value < lo or value > hi:
            reasons.append(f"{name}: {value} outside bounds [{lo}, {hi}]")
            continue
        clean[name] = value
    if reasons:
        raise LimitsValidationError(reasons)
    return clean


class ConnRiskLimitsReader:
    """Reads versions on any SQLite connection (even read-only)."""

    event_log = None

    def __init__(self, conn: Any) -> None:
        self._conn = conn

    def latest_risk_limits_version(self) -> dict | None:
        row = self._conn.execute(
            "SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None

    def list_risk_limits_versions(self, limit: int = 50) -> list[dict]:
        rows = self._conn.execute(
            "SELECT * FROM risk_limits_versions ORDER BY version DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


class RiskLimitsStore:
    """Access to active limits and version history."""

    def __init__(self, db: OfficeDB, defaults: dict[str, float | int]) -> None:
        self.db = db
        self.defaults = dict(defaults)

    def active(self) -> ActiveLimits:
        row = self.db.latest_risk_limits_version()
        if row is None:
            return ActiveLimits(0, None, None, dict(self.defaults))
        limits = {**self.defaults, **json.loads(row["after_json"])}
        return ActiveLimits(int(row["version"]), row["ts"], row["actor"], limits)

    def gate_limits(self) -> RiskGateLimits:
        return gate_limits_from(self.active().limits)

    def update(self, partial: dict[str, Any], reason: str, actor: str) -> ActiveLimits:
        """Creates a new version, an Inbox entry and the `risk_limits.updated` event.

        Must be called inside `db.transaction()`: the event reaches the bus only on commit.
        """
        clean = validate_partial(partial)
        if not reason or not reason.strip():
            raise LimitsValidationError(["Reason is mandatory"])
        before = self.active()
        after = {**before.limits, **clean}
        changed = {k: v for k, v in clean.items() if before.limits.get(k) != v}
        if not changed:
            raise LimitsValidationError(["No difference from active limits"])
        version = self.db.insert_risk_limits_version(
            actor=actor,
            reason=reason.strip(),
            before={k: before.limits[k] for k in changed},
            after=after,
        )
        summary = ", ".join(f"{k} {before.limits[k]} → {v}" for k, v in changed.items())
        self.db.add_inbox(
            "risk_limits_updated", f"Risk limits v{version} ({actor}): {summary}. {reason}"
        )
        active = self.active()
        if self.db.event_log is not None:
            self.db.event_log.append(
                type="risk_limits.updated",
                subject=f"risk_limits:{version}",
                payload={
                    "version": version,
                    "updated_by": actor,
                    "reason": reason.strip(),
                    "before": {k: before.limits[k] for k in changed},
                    "after": {k: v for k, v in changed.items()},
                    "limits": active.limits,
                },
                actor=actor,
            )
        return active

    def history(self, limit: int = 50) -> list[dict[str, Any]]:
        out = []
        for row in self.db.list_risk_limits_versions(limit):
            out.append(
                {
                    "version": int(row["version"]),
                    "ts": row["ts"],
                    "actor": row["actor"],
                    "reason": row["reason"],
                    "before": json.loads(row["before_json"]),
                    "after": {
                        k: v
                        for k, v in json.loads(row["after_json"]).items()
                        if k in json.loads(row["before_json"])
                    },
                }
            )
        return out


def next_earnings_date(db: OfficeDB, ticker: str, today: date) -> date | None:
    """The first known earnings date from today on, read from the DB; None when none is known."""
    row = db.connection.execute(
        "SELECT MIN(SUBSTR(date, 1, 10)) FROM earnings WHERE UPPER(symbol) = ? AND SUBSTR(date, 1, 10) >= ?",
        (ticker.upper(), today.isoformat()),
    ).fetchone()
    return date.fromisoformat(row[0]) if row[0] else None


def gate_limits_from(limits: dict[str, float | int]) -> RiskGateLimits:
    kwargs: dict[str, Any] = {}
    for name, (attr, typ) in LIMIT_FIELDS.items():
        v = limits[name]
        kwargs[attr] = int(v) if typ is int else Decimal(str(v))
    return RiskGateLimits(**kwargs)


def enabled_from(limits: dict[str, Any]) -> dict[str, bool]:
    """Enabled flag per guard from the limits dictionary (missing flag = enabled)."""
    return {key: bool(limits.get(key, True)) for key in RULE_FIELDS}


def active_gate_limits(db: OfficeDB, settings_limits: Any) -> RiskGateLimits:
    """Limits to pass to the Risk Gate: active version in the DB, otherwise office.toml defaults."""
    return RiskLimitsStore(db, defaults_from_settings(settings_limits)).gate_limits()


def active_gate_enabled(db: OfficeDB, settings_limits: Any) -> dict[str, bool]:
    """Active `rule.<name>.enabled` flags for the Risk Gate context."""
    store = RiskLimitsStore(db, defaults_from_settings(settings_limits))
    return enabled_from(store.active().limits)
