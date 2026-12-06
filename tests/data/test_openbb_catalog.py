"""Test per data.openbb_catalog: catalogo da obb finto, solo dati plain."""

from data.openbb_catalog import CatalogCommand, CatalogVendor, load_openbb_catalog


class _FakeCredentials:
    """Mima obb.user.credentials con i campi di credenziale OpenBB."""

    model_fields = {
        "fmp_api_key": None,
        "fred_api_key": None,
        "benzinga_api_key": None,
        "tiingo_token": None,
        "cftc_app_token": None,
    }


class _FakeCoverage:
    def __init__(self):
        self.providers = {
            "yfinance": [".equity.price.historical", ".news.company", ".equity.fundamental.metrics"],
            "fmp": [".equity.price.historical", ".economy.calendar", ".equity.calendar.earnings"],
            "fred": [".economy.calendar"],
            "sec": [".equity.fundamental.metrics"],
        }
        self.commands = {
            ".equity.price.historical": ["yfinance", "fmp"],
            ".news.company": ["yfinance"],
            ".equity.fundamental.metrics": ["yfinance", "sec"],
            ".economy.calendar": ["fmp", "fred"],
            ".equity.calendar.earnings": ["fmp"],
        }


class _FakeUser:
    credentials = _FakeCredentials()


class _FakeObb:
    coverage = _FakeCoverage()
    user = _FakeUser()


def test_catalog_from_fake_obb_is_plain_data():
    catalog = load_openbb_catalog(_FakeObb())

    # Nessun tipo OpenBB: solo dataclass/dizionari.
    assert isinstance(catalog.vendors, list)
    assert isinstance(catalog.commands, list)
    assert isinstance(catalog.domains, dict)

    # Tutti i vendor presenti.
    vendor_names = [v.name for v in catalog.vendors]
    assert vendor_names == ["fmp", "fred", "sec", "yfinance"]

    # yfinance è keyless: nessuna credenziale.
    yfinance = next(v for v in catalog.vendors if v.name == "yfinance")
    assert yfinance.commands == [
        "equity.fundamental.metrics",
        "equity.price.historical",
        "news.company",
    ]
    assert yfinance.credentials == []

    # fmp richiede fmp_api_key.
    fmp = next(v for v in catalog.vendors if v.name == "fmp")
    assert fmp.credentials == ["fmp_api_key"]

    # fred richiede fred_api_key.
    fred = next(v for v in catalog.vendors if v.name == "fred")
    assert fred.credentials == ["fred_api_key"]

    # Comandi con provider e dominio.
    hist = next(c for c in catalog.commands if c.route == "equity.price.historical")
    assert hist.providers == ["fmp", "yfinance"]
    assert hist.domain == "equity"

    cal = next(c for c in catalog.commands if c.route == "economy.calendar")
    assert cal.providers == ["fmp", "fred"]
    assert cal.domain == "economy"

    earn = next(c for c in catalog.commands if c.route == "equity.calendar.earnings")
    assert earn.providers == ["fmp"]

    news = next(c for c in catalog.commands if c.route == "news.company")
    assert news.domain == "news"

    # Raggruppamento per dominio.
    assert "equity" in catalog.domains
    assert "economy" in catalog.domains
    assert "news" in catalog.domains
    assert "equity.price.historical" in catalog.domains["equity"]
    assert "economy.calendar" in catalog.domains["economy"]


def test_catalog_to_dict_is_json_serializable():
    from data.openbb_catalog import catalog_to_dict

    catalog = load_openbb_catalog(_FakeObb())
    data = catalog_to_dict(catalog)

    assert set(data) == {"vendors", "commands", "domains"}
    assert isinstance(data["vendors"][0]["name"], str)
    assert isinstance(data["commands"][0]["route"], str)
    assert isinstance(data["commands"][0]["providers"], list)
    assert isinstance(data["domains"], dict)


def test_catalog_command_dataclass_defaults():
    cmd = CatalogCommand(route="equity.price.historical")
    assert cmd.providers == []
    assert cmd.domain == ""

    vendor = CatalogVendor(name="yfinance")
    assert vendor.commands == []
    assert vendor.credentials == []
