"""Single OpenBB gateway with per-account credentials and isolation in a single process.

The gateway applies its account's credentials immediately before every
call, under a module lock, and executes the call within the same lock,
so that two accounts in the same process never see each other's keys.
"""

from __future__ import annotations

import threading
from collections.abc import Mapping
from datetime import UTC, date, datetime, time
from typing import Any


class OpenBBGatewayError(RuntimeError):
    """Explicit OpenBB gateway error (route, provider, execution)."""


class OpenBBGateway:
    """Single OpenBB gateway.

    ``obb`` is the singleton imported from ``openbb`` and is injected so it can
    be replaced with a fake in tests.

    Per-account credentials are passed to ``run`` (or applied in advance with
    ``apply_credentials``) and written to ``obb.user.credentials`` under a
    module lock, guaranteeing that in a single process with multiple accounts
    every call sees only its own keys.
    """

    _credential_lock = threading.RLock()

    def __init__(self, obb: Any, credentials: Mapping[str, str] | None = None) -> None:
        self._obb = obb
        # Credentials of the account that owns this gateway. If set, before
        # every call they replace ALL of obb.user.credentials (missing fields
        # fall back to None), so an account never sees another account's keys
        # nor those loaded from ~/.openbb_platform.
        self._credentials = dict(credentials) if credentials is not None else None

    # --- credentials -----------------------------------------------------

    def apply_credentials(self, mapping: Mapping[str, str]) -> None:
        """Applies a map ``{credential_field: value}`` to ``obb.user.credentials``.

        It is the only point where credentials are written to OpenBB. It is
        executed under the module lock so as not to overlap credentials of
        different accounts in the same process.
        """
        credentials = self._obb.user.credentials
        with self._credential_lock:
            for field, value in mapping.items():
                if not hasattr(credentials, field):
                    raise OpenBBGatewayError(
                        f"Unknown OpenBB credential field: {field!r}"
                    )
                setattr(credentials, field, value)

    def run_with_credentials(
        self,
        credentials: Mapping[str, str],
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Applies the account's credentials and executes the OpenBB command under lock.

        Credentials are applied immediately before the call and the call itself
        happens within the same lock, so no other account can overwrite
        ``obb.user.credentials`` in the meantime.
        """
        with self._credential_lock:
            self._replace_all_credentials(credentials)
            return self._run_unlocked(route, provider, **params)

    def run(
        self,
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Executes an OpenBB command using already-applied credentials.

        Kept for compatibility; per-account calls use ``run_with_credentials``.
        """
        with self._credential_lock:
            if self._credentials is not None:
                self._replace_all_credentials(self._credentials)
            return self._run_unlocked(route, provider, **params)

    def _replace_all_credentials(self, mapping: Mapping[str, str]) -> None:
        """Sets ``mapping`` and zeroes out every other credential field (under lock)."""
        credentials = self._obb.user.credentials
        fields = getattr(type(credentials), "model_fields", None)
        names = list(fields) if isinstance(fields, dict) else [
            n for n in vars(credentials) if not n.startswith("_")
        ]
        for name in names:
            if name not in mapping:
                setattr(credentials, name, None)
        self.apply_credentials(mapping)

    # --- command execution ----------------------------------------------

    def _run_unlocked(
        self,
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Executes the OpenBB command assuming it is already within the lock."""
        route_clean = route.lstrip(".")
        if not route_clean:
            raise OpenBBGatewayError("Empty route")

        commands_map: dict[str, list[str]] = (
            getattr(self._obb.coverage, "commands", {}) or {}
        )
        serving = commands_map.get("." + route_clean)
        if serving is None:
            raise OpenBBGatewayError(
                f"Unknown OpenBB route: {route_clean!r}"
            )
        if provider not in serving:
            raise OpenBBGatewayError(
                f"The provider {provider!r} does not serve the route {route_clean!r} "
                f"(available providers: {', '.join(serving)})"
            )

        callable_cmd = self._resolve_command(route_clean)
        try:
            response = callable_cmd(provider=provider, **params)
        except TypeError as exc:
            raise OpenBBGatewayError(
                f"Unable to execute {route_clean!r} with provider {provider!r}: {exc}"
            ) from exc
        except Exception as exc:  # noqa: BLE001 - network/provider errors become explicit errors
            raise OpenBBGatewayError(
                f"OpenBB execution failed for {route_clean!r} "
                f"(provider {provider!r}): {exc}"
            ) from exc

        return self._to_records(response)

    def _resolve_command(self, route_clean: str) -> Any:
        """Resolves the callable ``obb.<route>`` from a dotted route."""
        obj: Any = self._obb
        for part in route_clean.split("."):
            if not hasattr(obj, part):
                raise OpenBBGatewayError(f"Unknown OpenBB route: {route_clean!r}")
            obj = getattr(obj, part)
        if not callable(obj):
            raise OpenBBGatewayError(f"OpenBB route not executable: {route_clean!r}")
        return obj

    @staticmethod
    def _to_records(response: Any) -> list[dict[str, Any]]:
        """Converts an OpenBB response into a list of plain dicts."""
        dataframe = getattr(response, "to_df", None)
        if dataframe is None:
            raise OpenBBGatewayError("OpenBB response has no to_df() method")
        df = dataframe()
        if hasattr(df, "reset_index"):
            df = df.reset_index()
        if hasattr(df, "to_dict"):
            records = df.to_dict("records")
            for record in records:
                if "Date" in record and "date" not in record:
                    record["date"] = record.pop("Date")
            return [_normalize_record(record) for record in records]
        # to_df() already returned a list of records.
        return [_normalize_record(record) for record in df]


def _normalize_record(record: dict[str, Any]) -> dict[str, Any]:
    """Normalizes record dates to timezone-aware UTC datetimes."""
    normalized: dict[str, Any] = {}
    for key, value in record.items():
        normalized[key] = _as_utc_optional(value)
    return normalized


def _as_utc_optional(value: Any) -> Any:
    """Converts a date/datetime value to a UTC datetime, otherwise returns it unchanged."""
    if isinstance(value, date) and not isinstance(value, datetime):
        value = datetime.combine(value, time.min)
    elif hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            value = value.replace(tzinfo=UTC)
        else:
            value = value.astimezone(UTC)
    return value


def openbb_credentials(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """OpenBB account credentials: ``OPENBB_<UPPER_FIELD>`` from the account env.

    Considers all fields of ``obb.user.credentials``. With an explicit ``env``
    (the account) it reads only that one, never the global secrets store.
    Never exposes the values.
    """
    from openbb import obb

    from storage.secrets import SecretsManager

    credentials = obb.user.credentials
    fields = getattr(type(credentials), "model_fields", None)
    names = list(fields) if isinstance(fields, dict) else [
        n for n in vars(credentials) if not n.startswith("_")
    ]
    manager = SecretsManager()
    mapping: dict[str, str] = {}
    for field in names:
        value = manager.get("OPENBB_" + field.upper(), env=env)
        if value:
            mapping[field] = value
    return mapping


def openbb_credential_configured(
    field: str, env: Mapping[str, str] | None = None
) -> bool:
    """Returns True if the OpenBB credential ``field`` is set.

    Looks up the secret ``OPENBB_<UPPER_FIELD>`` (e.g. ``OPENBB_FMP_API_KEY``)
    in the secrets store. This is the only function that performs the
    lookup, so it can be replaced later with per-account credentials.
    Returns only a boolean, never the value.
    """
    from storage.secrets import SecretsManager

    manager = SecretsManager()
    value = manager.get("OPENBB_" + field.upper(), env=env)
    return bool(value)
