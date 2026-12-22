"""runtime_health shows stored or live values, and says so when it has none: nothing is made up."""

from datetime import UTC, datetime

from bootstrap import build_test_office
from runtime.core import Runtime
from runtime.jobs import record_job_run
from storage.office_db import OfficeDB


def _runtime(tmp_path) -> Runtime:
    return Runtime(office=build_test_office(db=OfficeDB(tmp_path / "office.db")))


def _run_finished(rt: Runtime, status: str, error: str | None = None) -> None:
    rt.event_log.append("agent.run_finished", "run:1", {"status": status, "error": error}, "technical_analyst")


def test_nothing_is_reported_before_it_happened(tmp_path):
    health = _runtime(tmp_path).read.runtime_health()

    assert (health["started_ts"], health["uptime_s"]) == (None, None)
    assert health["jobs"], "the registered jobs are listed"
    assert {job["last_run_ts"] for job in health["jobs"]} == {None}
    assert {job["last_status"] for job in health["jobs"]} == {None}
    assert health["sse_clients"] == 0
    assert health["errors"] == []
    assert health["llm"] == {"ok": None, "detail": "Not checked: no agent has run yet"}


def test_start_time_and_last_job_run_come_from_the_events(tmp_path):
    rt = _runtime(tmp_path)
    started = rt.event_log.append("runtime.started", "runtime", {}, "runtime")
    record_job_run(rt, "data_refresh", datetime(2026, 12, 1, 8, 0, tzinfo=UTC))

    health = rt.read.runtime_health()

    assert health["started_ts"] == started.ts
    assert 0 <= health["uptime_s"] < 60
    last_runs = {job["name"]: job["last_run_ts"] for job in health["jobs"]}
    assert last_runs["data_refresh"] == "2026-12-01T08:00:00+00:00"
    assert last_runs["retention"] is None


def test_recent_errors_come_from_the_inbox(tmp_path):
    rt = _runtime(tmp_path)
    rt.office.db.add_inbox("backup_error", "Automatic backup failed")

    (error,) = rt.read.runtime_health()["errors"]

    assert (error["source"], error["message"]) == ("backup_error", "Automatic backup failed")


def test_model_state_is_the_outcome_of_the_last_agent_run(tmp_path):
    rt = _runtime(tmp_path)
    _run_finished(rt, "ok")
    assert rt.read.runtime_health()["llm"]["ok"] is True

    _run_finished(rt, "ProviderError", "401 unauthorized")
    _run_finished(rt, "RunCancelled", "Run cancelled")  # a stop says nothing about the model

    llm = rt.read.runtime_health()["llm"]
    assert llm["ok"] is False
    assert "401 unauthorized" in llm["detail"]


def test_a_broker_that_does_not_answer_is_down(tmp_path):
    rt = _runtime(tmp_path)

    def fail() -> None:
        raise ConnectionError("broker unreachable")

    rt.office.order_flow.broker.get_account = fail

    assert rt.read.runtime_health()["broker"] == {"ok": False, "detail": "broker unreachable"}
