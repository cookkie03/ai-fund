"""Checks on a settings change before it is saved, and the schema that drives them."""

import pytest

from config.office_settings import OfficeSettings
from config.settings_store import (
    SETTINGS_SCHEMA,
    SettingsStore,
    SettingsValidationError,
    get_nested,
)
from storage.office_db import OfficeDB


@pytest.fixture
def store(tmp_path):
    db = OfficeDB(tmp_path / "office.db")
    yield SettingsStore(db, OfficeSettings())
    db.close()


def test_every_setting_in_the_schema_exists_in_the_office_settings():
    defaults = OfficeSettings().model_dump()
    missing = [key for key in SETTINGS_SCHEMA if get_nested(defaults, key) is None]
    assert missing == []


@pytest.mark.parametrize("key, bad", [
    ("alerts.price.atr_k", "a lot"),
    ("alerts.price.atr_k", 99),
    ("alerts.price.atr_k", float("nan")),
    ("schedule.market_open", "25:99"),
    ("market.bar_timeframe", "2h"),
    ("max_parallel", 0),
])
def test_wrong_value_is_refused(store, key, bad):
    with pytest.raises(SettingsValidationError, match=key):
        store.validate_partial({key: bad})


def test_every_wrong_value_is_listed_and_nothing_is_saved(store):
    with pytest.raises(SettingsValidationError) as err:
        store.update({"max_parallel": 99, "nope": 1, "news.interval_minutes": 30}, "test", "luca")
    assert len(err.value.reasons) == 2
    assert store.latest_version_row() is None


def test_accepted_values_are_converted(store):
    change = {"max_parallel": "4", "alerts.price.atr_k": "2.5", "schedule.market_open": " 08:00 ",
              "market.bar_timeframe": "1w"}
    assert store.validate_partial(change) == {
        "max_parallel": 4, "alerts.price.atr_k": 2.5, "schedule.market_open": "08:00",
        "market.bar_timeframe": "1w",
    }


def test_restore_brings_back_an_old_version_as_a_new_one(store):
    store.update({"max_parallel": 4}, "first", "luca")
    store.update({"max_parallel": 8}, "second", "luca")
    assert store.restore(1, "undo", "luca") == {"version": 3}
    assert store.active_settings().max_parallel == 4
