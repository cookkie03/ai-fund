"""Catalogo OpenBB costruito per introspezione runtime.

Espone l'intero catalogo OpenBB (tutti i vendor, tutti i comandi) come dati
plain: nessun tipo o namespace OpenBB attraversa questo modulo.

Struttura restituita:
- ``vendors``: un entry per ogni fornitore, con i comandi che serve e i campi
  di credenziale che richiede (lista vuota per i vendor senza chiave, es.
  yfinance, sec, oecd, imf, federal_reserve, government_us).
- ``commands``: un entry per ogni comando, con i fornitori che lo servono e il
  dominio di primo livello (equity, economy, news, crypto, ...).
- ``domains``: raggruppamento dei comandi per dominio di primo livello.

I nomi di rotta sono restituiti senza il punto iniziale (es.
``"equity.price.historical"``) così da poterli usare direttamente con il
gateway.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class CatalogVendor:
    """Un fornitore OpenBB con i comandi che serve e le credenziali necessarie."""

    name: str
    commands: list[str] = field(default_factory=list)
    credentials: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CatalogCommand:
    """Un comando OpenBB con i fornitori che lo servono e il suo dominio."""

    route: str  # es. "equity.price.historical"
    providers: list[str] = field(default_factory=list)
    domain: str = ""


@dataclass(frozen=True)
class OpenBBCatalog:
    """Catalogo completo OpenBB in dati plain."""

    vendors: list[CatalogVendor] = field(default_factory=list)
    commands: list[CatalogCommand] = field(default_factory=list)
    domains: dict[str, list[str]] = field(default_factory=dict)


def _provider_for_credential(field: str, providers: list[str]) -> str | None:
    """Restituisce il provider a cui appartiene un campo di credenziale.

    OpenBB nomina i campi ``<provider>_<campo>`` (es. ``fmp_api_key``,
    ``tiingo_token``, ``cftc_app_token``). Si confronta il prefisso più lungo
    tra i provider noti. I campi che non corrispondono a nessun provider non
    sono assegnati a nessun vendor.
    """
    lowered = field.lower()
    match: str | None = None
    for provider in providers:
        plower = provider.lower()
        if lowered == plower or lowered.startswith(plower + "_"):
            if match is None or len(plower) > len(match):
                match = plower
    # Ritorna il nome con la casing originale del provider.
    if match is None:
        return None
    for provider in providers:
        if provider.lower() == match:
            return provider
    return match


def load_openbb_catalog(obb: Any) -> OpenBBCatalog:
    """Costruisce il catalogo introspectando ``obb`` (nessuna chiamata di rete).

    Si aspetta che ``obb`` esponga:
    - ``obb.coverage.providers``: provider -> lista di rotte (con punto iniziale)
    - ``obb.coverage.commands``: rotta -> lista di provider
    - ``obb.user.credentials``: modello pydantic con i campi di credenziale
    """
    providers_map: dict[str, list[str]] = getattr(obb.coverage, "providers", {}) or {}
    commands_map: dict[str, list[str]] = getattr(obb.coverage, "commands", {}) or {}
    credentials_obj = getattr(getattr(obb, "user", None), "credentials", None)
    credential_fields: list[str] = []
    if credentials_obj is not None:
        fields = getattr(credentials_obj, "model_fields", None)
        if fields is None:
            fields = getattr(credentials_obj, "__fields__", {})
        credential_fields = sorted(fields.keys())

    all_providers = sorted(providers_map.keys())

    # Credenziali per provider: campo -> provider di appartenenza.
    credential_to_provider: dict[str, str] = {}
    for field_name in credential_fields:
        owner = _provider_for_credential(field_name, all_providers)
        if owner is not None:
            credential_to_provider[field_name] = owner

    provider_credentials: dict[str, list[str]] = {p: [] for p in all_providers}
    for field_name, owner in credential_to_provider.items():
        provider_credentials.setdefault(owner, []).append(field_name)

    # Venditori.
    vendors: list[CatalogVendor] = []
    for provider in all_providers:
        routes = providers_map.get(provider, []) or []
        commands = sorted(route.lstrip(".") for route in routes)
        vendors.append(
            CatalogVendor(
                name=provider,
                commands=commands,
                credentials=sorted(provider_credentials.get(provider, [])),
            )
        )

    # Comandi.
    commands: list[CatalogCommand] = []
    domains: dict[str, list[str]] = {}
    for route, route_providers in commands_map.items():
        route_clean = route.lstrip(".")
        parts = route_clean.split(".")
        domain = parts[0] if parts else ""
        providers = sorted(route_providers or [])
        commands.append(
            CatalogCommand(route=route_clean, providers=providers, domain=domain)
        )
        domains.setdefault(domain, []).append(route_clean)

    commands.sort(key=lambda c: c.route)
    for domain in domains:
        domains[domain].sort()

    return OpenBBCatalog(vendors=vendors, commands=commands, domains=domains)


def catalog_to_dict(catalog: OpenBBCatalog) -> dict[str, Any]:
    """Serializza il catalogo in dizionari plain (pronti per JSON)."""
    return {
        "vendors": [
            {
                "name": v.name,
                "commands": list(v.commands),
                "credentials": list(v.credentials),
            }
            for v in catalog.vendors
        ],
        "commands": [
            {
                "route": c.route,
                "providers": list(c.providers),
                "domain": c.domain,
            }
            for c in catalog.commands
        ],
        "domains": {domain: list(routes) for domain, routes in catalog.domains.items()},
    }
