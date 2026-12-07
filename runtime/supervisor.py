"""Supervisore multi-conto: tiene un Runtime per conto nel medesimo processo.

Gestisce il ciclo di vita di ogni conto (avvio, riavvio, arresto), calcola lo
stato (`needs_setup`, `running`, `error`, `stopped`) e espone il primo conto
in esecuzione per le rotte legacy `/v1/…` (CLI compatibilità).
"""

from __future__ import annotations

import logging
import threading
from typing import TYPE_CHECKING, Any

from storage.control import (
    SECRET_KIND_BROKER,
    ControlStore,
    account_env_mapping,
    migrate_legacy_store,
)
from storage.office_db import utc_now_iso

if TYPE_CHECKING:
    from runtime.core import Runtime

logger = logging.getLogger(__name__)

# Chiavi restituite in `missing` quando il conto non può partire.
_MISSING_BROKER_KEY = "broker_key"
_MISSING_BROKER_SECRET = "broker_secret"
_MISSING_BROKER_URL = "broker_url"
_MISSING_LLM_ENDPOINT = "llm_endpoint"


class _AccountRuntime:
    """Stato e istanza di Runtime per un singolo conto."""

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
    """Tiene un Runtime per conto e ne gestisce il ciclo di vita."""

    def __init__(self, store: ControlStore) -> None:
        self.store = store
        self._runtimes: dict[str, _AccountRuntime] = {}
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ start

    def start_all(self) -> None:
        """Avvia tutti i conti configurati; quelli incompleti restano needs_setup."""
        with self._lock:
            migrate_legacy_store(self.store)
            for account in self.store.list_accounts():
                self._start_or_setup(account)

    def start_account(self, account_id: str) -> _AccountRuntime | None:
        """Avvia un singolo conto (usato dal sign-up), o None se non esiste."""
        with self._lock:
            account = self.store.get_account(account_id)
            if account is None:
                return None
            self._start_or_setup(account)
            return self._runtimes.get(account_id)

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
                "Conto %s (%s) non può partire: manca %s",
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
            logger.info("Conto %s (%s) avviato (%s)", aid, account.name, account.db_path)
        except Exception as exc:  # noqa: BLE001 - il conto resta in error, il processo continua
            detail = str(exc)
            ar = _AccountRuntime(aid)
            ar.status = "error"
            ar.status_detail = detail
            self._runtimes[aid] = ar
            logger.exception(
                "Impossibile avviare il conto %s (%s): %s", aid, account.name, detail
            )

    def _compute_missing(self, account: Any) -> list[str]:
        """Restituisce cosa impedisce al conto di partire (nessun segreto)."""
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
        """Costruisce un Runtime isolato per il conto con il proprio env mapping."""
        from runtime.core import Runtime

        env = account_env_mapping(account, self.store)
        env["TRADING_AGENT_DB"] = account.db_path
        return Runtime.from_settings(env=env, account_label=account.name)

    # ------------------------------------------------------------------ restart

    def restart(self, account_id: str) -> _AccountRuntime | None:
        """Ferma il Runtime del conto (se presente) e lo ricostruisce.

        Restituisce lo stato aggiornato del conto, o None se il conto non esiste.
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
                logger.info("Conto %s riavviato (%s)", account_id, account.db_path)
            except Exception as exc:  # noqa: BLE001
                detail = str(exc)
                ar = _AccountRuntime(account_id)
                ar.status = "error"
                ar.status_detail = detail
                self._runtimes[account_id] = ar
                logger.exception("Impossibile riavviare il conto %s: %s", account_id, detail)
            return self._runtimes[account_id]

    def stop_account(self, account_id: str) -> bool:
        """Ferma e rimuove il Runtime di un conto. True se era presente."""
        with self._lock:
            ar = self._runtimes.pop(account_id, None)
            if ar is None:
                return False
            self._stop_account_runtime(ar)
            return True

    def _stop_account_runtime(self, ar: _AccountRuntime) -> None:
        """Ferma scheduler e Runtime di un conto, rilasciando il lock del DB."""
        if ar.scheduler_thread is not None:
            try:
                if ar.runtime is not None:
                    ar.runtime.scheduler.stop()
            except Exception:
                logger.exception(
                    "Errore nello stop del scheduler del conto %s", ar.account_id
                )
            try:
                ar.scheduler_thread.join(timeout=5.0)
            except Exception:
                pass
        if ar.runtime is not None:
            try:
                ar.runtime.stop()
            except Exception:
                logger.exception(
                    "Errore nello stop del Runtime del conto %s", ar.account_id
                )

    # ------------------------------------------------------------------ stop all

    def stop_all(self) -> None:
        """Ferma tutti i Runtime rilasciando i lock dei DB."""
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
        """Restituisce il primo Runtime in esecuzione (per le rotte legacy /v1/…)."""
        with self._lock:
            for ar in self._runtimes.values():
                if ar.status == "running" and ar.runtime is not None:
                    return ar.runtime
        return None

    def running_accounts(self) -> list[str]:
        with self._lock:
            return [aid for aid, ar in self._runtimes.items() if ar.status == "running"]

    def is_running(self, account_id: str) -> bool:
        ar = self.get(account_id)
        return ar is not None and ar.status == "running" and ar.runtime is not None

    def account_env(self, account_id: str) -> dict[str, str] | None:
        """Restituisce l'env mapping del conto (per i test di isolamento)."""
        account = self.store.get_account(account_id)
        if account is None:
            return None
        return account_env_mapping(account, self.store)

    def pending_restart_for(self, account_id: str) -> bool:
        """True se la configurazione è cambiata dopo l'avvio del conto."""
        ar = self._runtimes.get(account_id)
        if ar is None or ar.runtime is None:
            return False
        account = self.store.get_account(account_id)
        if account is None:
            return False
        return ar.config_version_at_start is not None and account.config_version != ar.config_version_at_start
