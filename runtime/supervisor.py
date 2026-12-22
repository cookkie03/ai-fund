"""Multi-account supervisor: holds one Runtime per account in the same process.

Manages the lifecycle of each account (start, restart, stop), computes its
status (`needs_setup`, `running`, `error`, `stopped`) and exposes the first
running account for the legacy `/v1/…` routes (CLI compatibility).
"""

from __future__ import annotations

import logging
import threading
from typing import TYPE_CHECKING, Any

from config import env as env_names
from storage.account_env import account_env_mapping, migrate_legacy_store
from storage.control import ControlStore
from storage.control_secrets import SECRET_KIND_BROKER
from storage.office_db import utc_now_iso

if TYPE_CHECKING:
    from runtime.core import Runtime
    from storage.office_db import OfficeDB

logger = logging.getLogger(__name__)

# Keys returned in `missing` when the account cannot start.
_MISSING_BROKER_KEY = "broker_key"
_MISSING_BROKER_SECRET = "broker_secret"
_MISSING_BROKER_URL = "broker_url"
_MISSING_LLM_ENDPOINT = "llm_endpoint"


class _AccountRuntime:
    """Status and Runtime instance for a single account."""

    def __init__(self, account_id: str) -> None:
        self.account_id = account_id
        self.runtime: Runtime | None = None
        self.scheduler_thread: threading.Thread | None = None
        self.status: str = "stopped"  # needs_setup | running | error | stopped
        self.status_detail: str | None = None
        self.missing: list[str] = []
        self.pending_restart: bool = False
        self.config_version_at_start: int | None = None
        self.started_at: str | None = None

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.account_id,
            "status": self.status,
            "status_detail": self.status_detail,
            "missing": list(self.missing),
            "pending_restart": self.pending_restart,
            "runtime_base": f"/acct/{self.account_id}",
            "started_at": self.started_at,
        }


class Supervisor:
    """Holds one Runtime per account and manages its lifecycle."""

    def __init__(self, store: ControlStore) -> None:
        self.store = store
        self._runtimes: dict[str, _AccountRuntime] = {}
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ start

    def start_all(self) -> None:
        """Starts all configured accounts; incomplete ones remain needs_setup."""
        with self._lock:
            migrate_legacy_store(self.store)
            for account in self.store.list_accounts():
                self._start_or_setup(account)

    def _start_or_setup(self, account: Any) -> None:
        aid = account.id
        existing = self._runtimes.get(aid)
        if existing is not None and existing.status == "running":
            return

        missing = self._compute_missing(account)
        if missing:
            ar = _AccountRuntime(aid)
            ar.status = "needs_setup"
            ar.missing = missing
            self._runtimes[aid] = ar
            logger.warning(
                "Account %s (%s) cannot start: missing %s",
                aid,
                account.name,
                ", ".join(missing),
            )
            return

        try:
            rt = self._build_runtime(account)
            rt.start()
            ar = _AccountRuntime(aid)
            ar.runtime = rt
            ar.status = "running"
            ar.config_version_at_start = account.config_version
            ar.started_at = utc_now_iso()
            self._runtimes[aid] = ar
            thread = threading.Thread(target=rt.scheduler.run, daemon=True)
            ar.scheduler_thread = thread
            thread.start()
            logger.info("Account %s (%s) started (%s)", aid, account.name, account.db_path)
        except Exception as exc:  # noqa: BLE001 - the account stays in error, the process continues
            detail = str(exc)
            ar = _AccountRuntime(aid)
            ar.status = "error"
            ar.status_detail = detail
            self._runtimes[aid] = ar
            logger.exception(
                "Unable to start account %s (%s): %s", aid, account.name, detail
            )

    def _compute_missing(self, account: Any) -> list[str]:
        """Returns what prevents the account from starting (no secrets)."""
        missing: list[str] = []
        if not account.broker_url:
            missing.append(_MISSING_BROKER_URL)
        broker_key = self.store.get_secret(account.id, SECRET_KIND_BROKER, "api_key")
        if not broker_key:
            missing.append(_MISSING_BROKER_KEY)
        broker_secret = self.store.get_secret(account.id, SECRET_KIND_BROKER, "secret_key")
        if not broker_secret:
            missing.append(_MISSING_BROKER_SECRET)
        default_llm = self.store.get_default_llm_endpoint(account.id)
        if default_llm is None:
            missing.append(_MISSING_LLM_ENDPOINT)
        return missing

    def _build_runtime(self, account: Any) -> Runtime:
        """Builds an isolated Runtime for the account with its own env mapping."""
        from runtime.core import Runtime

        env = account_env_mapping(account, self.store)
        env[env_names.DB] = account.db_path
        return Runtime.from_settings(env=env, account_label=account.name)

    # ------------------------------------------------------------------ restart

    def restart(self, account_id: str) -> _AccountRuntime | None:
        """Stops the account's Runtime (if present) and rebuilds it.

        Returns the updated account status, or None if the account does not exist.
        """
        with self._lock:
            account = self.store.get_account(account_id)
            if account is None:
                return None

            old = self._runtimes.pop(account_id, None)
            if old is not None:
                self._stop_account_runtime(old)

            missing = self._compute_missing(account)
            if missing:
                ar = _AccountRuntime(account_id)
                ar.status = "needs_setup"
                ar.missing = missing
                self._runtimes[account_id] = ar
                return ar

            try:
                rt = self._build_runtime(account)
                rt.start()
                ar = _AccountRuntime(account_id)
                ar.runtime = rt
                ar.status = "running"
                ar.config_version_at_start = account.config_version
                ar.started_at = utc_now_iso()
                self._runtimes[account_id] = ar
                thread = threading.Thread(target=rt.scheduler.run, daemon=True)
                ar.scheduler_thread = thread
                thread.start()
                logger.info("Account %s restarted (%s)", account_id, account.db_path)
            except Exception as exc:  # noqa: BLE001
                detail = str(exc)
                ar = _AccountRuntime(account_id)
                ar.status = "error"
                ar.status_detail = detail
                self._runtimes[account_id] = ar
                logger.exception("Unable to restart account %s: %s", account_id, detail)
            return self._runtimes[account_id]

    def restart_if_running(self, account_id: str) -> _AccountRuntime | None:
        """Restarts the account only if its runtime is active (status ``running``).

        A ``stopped`` / ``needs_setup`` account is not started by these
        changes: it picks up the change at its next start.
        """
        with self._lock:
            ar = self._runtimes.get(account_id)
            if ar is None or ar.status != "running":
                return None
            return self.restart(account_id)

    def _stop_account_runtime(self, ar: _AccountRuntime) -> None:
        """Stops scheduler and Runtime of an account, releasing the DB lock."""
        if ar.scheduler_thread is not None:
            try:
                if ar.runtime is not None:
                    ar.runtime.scheduler.stop()
            except Exception:
                logger.exception(
                    "Error stopping the scheduler of account %s", ar.account_id
                )
            try:
                ar.scheduler_thread.join(timeout=5.0)
            except Exception as err:
                logger.warning("Joining the scheduler thread failed: %s", err)
        if ar.runtime is not None:
            try:
                ar.runtime.stop()
            except Exception:
                logger.exception(
                    "Error stopping the Runtime of account %s", ar.account_id
                )

    def stop(self, account_id: str) -> None:
        """Stops the account's Runtime and forgets it, so no request can reach it any more."""
        with self._lock:
            ar = self._runtimes.pop(account_id, None)
            if ar is not None:
                self._stop_account_runtime(ar)

    # ------------------------------------------------------------------ stop all

    def stop_all(self) -> None:
        """Stops all Runtimes releasing the DB locks."""
        with self._lock:
            for ar in list(self._runtimes.values()):
                self._stop_account_runtime(ar)
            self._runtimes.clear()

    # ------------------------------------------------------------------ get / first

    def get(self, account_id: str) -> _AccountRuntime | None:
        with self._lock:
            ar = self._runtimes.get(account_id)
            if ar is not None:
                return ar
            account = self.store.get_account(account_id)
            if account is None:
                return None
            ar = _AccountRuntime(account_id)
            ar.status = "stopped"
            return ar

    def first_running(self) -> Runtime | None:
        """Returns the first running Runtime (for the legacy /v1/… routes)."""
        with self._lock:
            for ar in self._runtimes.values():
                if ar.status == "running" and ar.runtime is not None:
                    return ar.runtime
        return None

    def running_databases(self) -> list[OfficeDB]:
        """The office databases of the running accounts."""
        with self._lock:
            return [ar.runtime.office.db for ar in self._runtimes.values() if ar.status == "running" and ar.runtime]

    def pending_restart_for(self, account_id: str) -> bool:
        """True if the configuration changed after the account started."""
        ar = self._runtimes.get(account_id)
        if ar is None or ar.runtime is None:
            return False
        account = self.store.get_account(account_id)
        if account is None:
            return False
        return ar.config_version_at_start is not None and account.config_version != ar.config_version_at_start
