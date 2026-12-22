"""Single OpenBB gateway with per-account credentials and isolation in a single process.

The gateway applies its account's credentials immediately before every
call, under a module lock, and executes the call within the same lock,
so that two accounts in the same process never see each other's keys.
Waiting for the lock and for the call are both bounded: a hung vendor
call fails its caller after the timeout instead of blocking every account.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Mapping
from datetime import UTC, date, datetime, time
from typing import Any

from config.defaults import DEFAULT_OPENBB_CALL_TIMEOUT_S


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

    # A plain Lock (not RLock): a timed-out call releases it from its worker thread when it really ends.
    _credential_lock = threading.Lock()

    def __init__(
        self,
        obb: Any,
        credentials: Mapping[str, str] | None = None,
        call_timeout_s: float = DEFAULT_OPENBB_CALL_TIMEOUT_S,
    ) -> None:
        self._obb = obb
        self._call_timeout_s = call_timeout_s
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
        self._acquire()
        try:
            self._apply_unlocked(mapping)
        finally:
            self._credential_lock.release()

    def _apply_unlocked(self, mapping: Mapping[str, str]) -> None:
        credentials = self._obb.user.credentials
        for field, value in mapping.items():
            if not hasattr(credentials, field):
                raise OpenBBGatewayError(f"Unknown OpenBB credential field: {field!r}")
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
        def call() -> list[dict[str, Any]]:
            self._replace_all_credentials(credentials)
            return self._run_unlocked(route, provider, **params)

        return self._locked_call(call, route)

    def run(
        self,
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Executes an OpenBB command using already-applied credentials.

        Kept for compatibility; per-account calls use ``run_with_credentials``.
        """
        def call() -> list[dict[str, Any]]:
            if self._credentials is not None:
                self._replace_all_credentials(self._credentials)
            return self._run_unlocked(route, provider, **params)

        return self._locked_call(call, route)

    def _acquire(self) -> None:
        if not self._credential_lock.acquire(timeout=self._call_timeout_s):
            raise OpenBBGatewayError(
                f"OpenBB is busy: another call has held it for over {self._call_timeout_s:g}s"
            )

    def _locked_call(self, call: Callable[[], list[dict[str, Any]]], route: str) -> list[dict[str, Any]]:
        """Runs ``call`` under the lock in a worker thread and waits at most the call timeout.

        The worker keeps the lock until the call really ends, so a timed-out call can never
        run with another account's credentials; its caller gets an explicit error meanwhile.
        """
        self._acquire()
        outcome: dict[str, Any] = {}

        def worker() -> None:
            try:
                outcome["records"] = call()
            except BaseException as exc:  # noqa: BLE001 - re-raised in the caller below
                outcome["error"] = exc
            finally:
                self._credential_lock.release()

        thread = threading.Thread(target=worker, name=f"openbb:{route}", daemon=True)
        try:
            thread.start()
        except BaseException:
            self._credential_lock.release()
            raise
        thread.join(self._call_timeout_s)
        if thread.is_alive():
            raise OpenBBGatewayError(f"OpenBB call {route!r} timed out after {self._call_timeout_s:g}s")
        if "error" in outcome:
            raise outcome["error"]
        return outcome["records"]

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
        self._apply_unlocked(mapping)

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
            from openbb_core.provider.utils.errors import EmptyDataError

            if isinstance(exc, EmptyDataError):  # the vendor answered: it has nothing for this request
                return []
            raise OpenBBGatewayError(
                f"OpenBB execution failed for {route_clean!r} "
                f"(provider {provider!r}): {exc}"
            ) from exc

        return _without_estimates(self._to_records(response), response)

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
        if getattr(response, "results", None) == []:  # to_df() raises on an empty answer
            return []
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


def _without_estimates(records: list[dict[str, Any]], response: Any) -> list[dict[str, Any]]:
    """Blanks the statement lines OpenBB's ``sec`` vendor worked out by itself, zeros included.

    It fills the lines a company did not report and says so only in the metadata, e.g.
    ``fields["goodwill"]["sources"]["2025-09-30"] = "imputed-zero: ..."``.
    """
    metadata = (getattr(response, "extra", None) or {}).get("results_metadata") or {}
    for name, field in (metadata.get("fields") or {}).items():
        for day, source in (field.get("sources") or {}).items():
            if not source.startswith("imputed"):
                continue
            for record in records:
                if str(record.get("period_ending"))[:10] == day:
                    record[name] = None
    return records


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
