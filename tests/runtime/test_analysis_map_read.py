"""The map of one analysis shows only what was stored: who spoke to whom, tools used, proposal and order."""

from bootstrap import build_test_office
from runtime.core import Runtime
from storage.office_db import OfficeDB

NOW = "2026-12-22T15:00:00Z"
DESK = "ticker:NVDA"
PM = "portfolio_manager"


def _runtime(tmp_path) -> Runtime:
    return Runtime(office=build_test_office(db=OfficeDB(tmp_path / "office.db")))


def _say(db: OfficeDB, cycle_id: int, author: str, reader: str, text: str = "Hello") -> None:
    chat = db.get_or_create_chat(reader, "NVDA")
    db.append_message(chat_id=chat, author=author, text=text, kind="original", cycle_id=cycle_id, ts=NOW)


def _add_proposal(db: OfficeDB, cycle_id: int) -> int:
    return db.connection.execute(
        "INSERT INTO proposals (ticker, agent, status, direction, conviction, submitted_ts, reason, cycle_id, "
        "decided_by, decision_reason) VALUES ('NVDA', ?, 'accepted', 'buy', 0.7, ?, 'Trend', ?, ?, 'Small size')",
        (DESK, NOW, cycle_id, PM),
    ).lastrowid


def test_links_join_two_agents_and_leave_out_the_system_and_own_replies(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db
    cycle = db.open_cycle(ticker="NVDA", opened_ts=NOW)
    other = db.open_cycle(ticker="AMD", opened_ts=NOW)
    _say(db, cycle, "system", DESK, "Source: Manual Request")
    _say(db, cycle, DESK, "risk_analyst")
    _say(db, cycle, "risk_analyst", "risk_analyst")
    _say(db, cycle, "risk_analyst", DESK)
    _say(db, cycle, "risk_analyst", DESK)
    _say(db, other, DESK, PM)

    assert rt.read.analysis_map(cycle)["links"] == [
        {"from": DESK, "to": "risk_analyst", "messages": 1},
        {"from": "risk_analyst", "to": DESK, "messages": 2},
    ]


def test_tools_are_counted_per_agent_with_their_errors_and_without_messages(tmp_path):
    rt = _runtime(tmp_path)
    db = rt.office.db
    cycle = db.open_cycle(ticker="NVDA", opened_ts=NOW)
    for tool, error in (("ohlcv", None), ("ohlcv", "No data"), ("send_message", None)):
        db.connection.execute(
            "INSERT INTO tool_calls (ts, agent, tool, error, cycle_id) VALUES (?, 'technical_analyst', ?, ?, ?)",
            (NOW, tool, error, cycle),
        )
    assert rt.read.analysis_map(cycle)["tools"] == [
        {"agent": "technical_analyst", "tool": "ohlcv", "calls": 2, "errors": 1}
    ]


def test_the_order_is_found_through_its_proposal(tmp_path, auth_client):
    rt = _runtime(tmp_path)
    db = rt.office.db
    cycle = db.open_cycle(ticker="NVDA", opened_ts=NOW)
    proposal = _add_proposal(db, cycle)
    db.connection.execute(
        "INSERT INTO orders (ticker, side, draft_json, draft_hash, approval_status, client_order_id, status, "
        "created_ts, proposal_id) VALUES ('NVDA', 'buy', '{}', 'h', 'pending', 'c1', 'pending', ?, ?)",
        (NOW, proposal),
    )
    db.connection.commit()

    result = auth_client(rt).get("/v1/read/analysis_map", params={"id": cycle}).json()

    assert (result["proposal"]["decided_by"], result["proposal"]["decision_reason"]) == (PM, "Small size")
    assert (result["order"]["side"], result["order"]["approval_status"]) == ("buy", "pending")
    assert result["stopped_because"] is None


def test_an_analysis_stopped_by_the_system_says_why(tmp_path):
    rt = _runtime(tmp_path)
    cycle = rt.office.db.open_cycle(ticker="NVDA", opened_ts=NOW)
    reason = "Auto-deferred: order not executed. Reason: cash reserve"
    _say(rt.office.db, cycle, "system", PM, reason)
    result = rt.read.analysis_map(cycle)
    assert (result["stopped_because"], result["proposal"], result["order"]) == (reason, None, None)


def test_an_unknown_analysis_is_not_an_empty_map(tmp_path, auth_client):
    assert auth_client(_runtime(tmp_path)).get("/v1/read/analysis_map", params={"id": 99}).status_code == 404
