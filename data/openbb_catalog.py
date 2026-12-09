"""OpenBB catalog built for runtime introspection.

Exposes the entire OpenBB catalog (all vendors, all commands) as plain
data: no OpenBB type or namespace crosses this module.

Returned structure:
- ``vendors``: one entry per vendor, with the commands it serves and the
  credential fields it requires (empty list for keyless vendors, e.g.
  yfinance, sec, oecd, imf, federal_reserve, government_us).
- ``commands``: one entry per command, with the providers that serve it and
  the top-level domain (equity, economy, news, crypto, ...).
- ``domains``: grouping of commands by top-level domain.

Route names are returned without the leading dot (e.g.
``"equity.price.historical"``) so they can be used directly with the
gateway.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class CatalogVendor:
    """An OpenBB vendor with the commands it serves and the credentials it requires."""

    name: str
    commands: list[str] = field(default_factory=list)
    credentials: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CatalogCommand:
    """An OpenBB command with the providers that serve it and its domain."""

    route: str  # e.g. "equity.price.historical"
    providers: list[str] = field(default_factory=list)
    domain: str = ""


@dataclass(frozen=True)
class OpenBBCatalog:
    """Complete OpenBB catalog in plain data."""

    vendors: list[CatalogVendor] = field(default_factory=list)
    commands: list[CatalogCommand] = field(default_factory=list)
    domains: dict[str, list[str]] = field(default_factory=dict)


def _provider_for_credential(field: str, providers: list[str]) -> str | None:
    """Returns the provider a credential field belongs to.

    OpenBB names fields ``<provider>_<field>`` (e.g. ``fmp_api_key``,
    ``tiingo_token``, ``cftc_app_token``). The longest prefix among known
    providers is compared. Fields that match no provider are assigned to no
    vendor.
    """
    lowered = field.lower()
    match: str | None = None
    for provider in providers:
        plower = provider.lower()
        if lowered == plower or lowered.startswith(plower + "_"):
            if match is None or len(plower) > len(match):
                match = plower
    # Returns the name with the provider's original casing.
    if match is None:
        return None
    for provider in providers:
        if provider.lower() == match:
            return provider
    return match


def load_openbb_catalog(obb: Any) -> OpenBBCatalog:
    """Builds the catalog by introspecting ``obb`` (no network calls).

    It expects ``obb`` to expose:
    - ``obb.coverage.providers``: provider -> list of routes (with leading dot)
    - ``obb.coverage.commands``: route -> list of providers
    - ``obb.user.credentials``: pydantic model with credential fields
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
    """Serializes the catalog into plain dicts (JSON-ready)."""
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
