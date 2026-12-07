"""Gateway unico verso OpenBB con credenziali per account e isolamento in un singolo processo.

Il gateway applica le credenziali del proprio conto immediatamente prima di ogni
chiamata, sotto un lock di modulo, ed esegue la chiamata dentro lo stesso lock,
così che due conti nello stesso processo non vedano mai le chiavi dell'altro.
"""

from __future__ import annotations

import threading
from collections.abc import Mapping
from datetime import UTC, date, datetime, time
from typing import Any


class OpenBBGatewayError(RuntimeError):
    """Errore esplicito del gateway OpenBB (route, provider, esecuzione)."""


class OpenBBGateway:
    """Gateway unico verso OpenBB.

    ``obb`` è il singleton importato da ``openbb`` e viene iniettato così da
    poterlo sostituire con un falso nei test.

    Le credenziali per account vengono passate a ``run`` (o applicate
    preventivamente con ``apply_credentials``) e scritte su
    ``obb.user.credentials`` sotto un lock di module, garantendo che in un
    singolo processo con più conti ogni chiamata veda solo le proprie chiavi.
    """

    _credential_lock = threading.RLock()

    def __init__(self, obb: Any, credentials: Mapping[str, str] | None = None) -> None:
        self._obb = obb
        # Credenziali del conto che possiede questo gateway. Se impostate, prima
        # di ogni chiamata sostituiscono TUTTO obb.user.credentials (i campi non
        # presenti tornano a None), così un conto non vede mai le chiavi di un
        # altro né quelle caricate da ~/.openbb_platform.
        self._credentials = dict(credentials) if credentials is not None else None

    # --- credenziali -----------------------------------------------------

    def apply_credentials(self, mapping: Mapping[str, str]) -> None:
        """Applica una mappa ``{campo_credenziale: valore}`` a ``obb.user.credentials``.

        È l'unico punto in cui le credenziali vengono scritte su OpenBB. Viene
        eseguita sotto il lock di module per non sovrapporre credenziali di
        conti diversi nello stesso processo.
        """
        credentials = self._obb.user.credentials
        with self._credential_lock:
            for field, value in mapping.items():
                if not hasattr(credentials, field):
                    raise OpenBBGatewayError(
                        f"Campo di credenziale OpenBB sconosciuto: {field!r}"
                    )
                setattr(credentials, field, value)

    def run_with_credentials(
        self,
        credentials: Mapping[str, str],
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Applica le credenziali del conto ed esegue il comando OpenBB sotto lock.

        Le credenziali vengono applicate subito prima della chiamata e la
        chiamata stessa avviene dentro lo stesso lock, così nessun altro conto
        può sovrascrivere ``obb.user.credentials`` nel frattempo.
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
        """Esegue un comando OpenBB usando le credenziali già applicate.

        Mantenuta per compatibilità; le nuove chiamate per-conto usano
        ``run_with_credentials``.
        """
        with self._credential_lock:
            if self._credentials is not None:
                self._replace_all_credentials(self._credentials)
            return self._run_unlocked(route, provider, **params)

    def _replace_all_credentials(self, mapping: Mapping[str, str]) -> None:
        """Imposta ``mapping`` e azzera ogni altro campo di credenziale (sotto lock)."""
        credentials = self._obb.user.credentials
        fields = getattr(type(credentials), "model_fields", None)
        names = list(fields) if isinstance(fields, dict) else [
            n for n in vars(credentials) if not n.startswith("_")
        ]
        for name in names:
            if name not in mapping:
                setattr(credentials, name, None)
        self.apply_credentials(mapping)

    # --- esecuzione comandi ----------------------------------------------

    def _run_unlocked(
        self,
        route: str,
        provider: str,
        **params: Any,
    ) -> list[dict[str, Any]]:
        """Esegue il comando OpenBB presupponendo di essere già dentro il lock."""
        route_clean = route.lstrip(".")
        if not route_clean:
            raise OpenBBGatewayError("Route vuota")

        commands_map: dict[str, list[str]] = (
            getattr(self._obb.coverage, "commands", {}) or {}
        )
        serving = commands_map.get("." + route_clean)
        if serving is None:
            raise OpenBBGatewayError(
                f"Route OpenBB sconosciuta: {route_clean!r}"
            )
        if provider not in serving:
            raise OpenBBGatewayError(
                f"Il provider {provider!r} non serve la route {route_clean!r} "
                f"(provider disponibili: {', '.join(serving)})"
            )

        callable_cmd = self._resolve_command(route_clean)
        try:
            response = callable_cmd(provider=provider, **params)
        except TypeError as exc:
            raise OpenBBGatewayError(
                f"Impossibile eseguire {route_clean!r} con provider {provider!r}: {exc}"
            ) from exc
        except Exception as exc:  # noqa: BLE001 - errori di rete/provider diventano errori espliciti
            raise OpenBBGatewayError(
                f"Esecuzione OpenBB fallita per {route_clean!r} "
                f"(provider {provider!r}): {exc}"
            ) from exc

        return self._to_records(response)

    def _resolve_command(self, route_clean: str) -> Any:
        """Risolve l'oggetto callable ``obb.<route>`` da una rotta a punti."""
        obj: Any = self._obb
        for part in route_clean.split("."):
            if not hasattr(obj, part):
                raise OpenBBGatewayError(f"Route OpenBB sconosciuta: {route_clean!r}")
            obj = getattr(obj, part)
        if not callable(obj):
            raise OpenBBGatewayError(f"Route OpenBB non eseguibile: {route_clean!r}")
        return obj

    @staticmethod
    def _to_records(response: Any) -> list[dict[str, Any]]:
        """Converte una risposta OpenBB in lista di dizionari plain."""
        dataframe = getattr(response, "to_df", None)
        if dataframe is None:
            raise OpenBBGatewayError("Risposta OpenBB senza metodo to_df()")
        df = dataframe()
        if hasattr(df, "reset_index"):
            df = df.reset_index()
        if hasattr(df, "to_dict"):
            records = df.to_dict("records")
            for record in records:
                if "Date" in record and "date" not in record:
                    record["date"] = record.pop("Date")
            return [_normalize_record(record) for record in records]
        # to_df() ha già restituito una lista di record.
        return [_normalize_record(record) for record in df]


def _normalize_record(record: dict[str, Any]) -> dict[str, Any]:
    """Normalizza le date di un record a datetime UTC consapevoli del fuso."""
    normalized: dict[str, Any] = {}
    for key, value in record.items():
        normalized[key] = _as_utc_optional(value)
    return normalized


def _as_utc_optional(value: Any) -> Any:
    """Converte un valore data/datetime a datetime UTC, altrimenti lo restituisce invariato."""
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
