"""Characterization of the shared decoders for stored order drafts and ticker state."""

import json

import pytest

from execution.order_draft import parse_draft_json
from storage.office_db import parse_state_json


@pytest.mark.parametrize("raw", [None, ""])
def test_missing_draft_decodes_to_empty_dict(raw):
    assert parse_draft_json(raw) == {}


def test_draft_round_trips():
    draft = {"stop": "95.5", "atr": "1.2", "take_profit": "110"}
    assert parse_draft_json(json.dumps(draft)) == draft


def test_malformed_draft_raises_value_error():
    with pytest.raises(ValueError):
        parse_draft_json("{not json")


@pytest.mark.parametrize("row", [None, {"state_json": None}, {"state_json": ""}])
def test_missing_state_decodes_to_none(row):
    assert parse_state_json(row) is None


def test_state_round_trips():
    assert parse_state_json({"state_json": '{"decision": {"status": "accepted"}}'}) == {
        "decision": {"status": "accepted"}
    }


def test_malformed_state_raises_value_error():
    with pytest.raises(ValueError):
        parse_state_json({"state_json": "{oops"})
