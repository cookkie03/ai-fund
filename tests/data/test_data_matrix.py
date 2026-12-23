"""The data matrix must describe the code as it is."""

from data.cache import SUPPORTED_KINDS
from data.providers.calendar_vendors import CALENDAR_VENDORS
from scripts.data_matrix import DOC, KINDS, VENDORS, load_catalog, render


def test_matrix_covers_every_kind_and_only_vendors_that_serve_it() -> None:
    catalog = load_catalog()
    serving = {c.route: c.providers for c in catalog.commands}
    assert set(KINDS) == SUPPORTED_KINDS
    for kind, (_, vendors, routes, _) in KINDS.items():
        for vendor in vendors:
            assert vendor in VENDORS
            if kind == "econ_calendar":
                assert vendor in CALENDAR_VENDORS
            elif vendor != "alpaca":
                assert any(vendor in serving[route] for route in routes), (kind, vendor)


def test_document_is_up_to_date() -> None:
    assert DOC.read_text(encoding="utf-8") == render(load_catalog()), (
        "Run: uv run python -m scripts.data_matrix"
    )
