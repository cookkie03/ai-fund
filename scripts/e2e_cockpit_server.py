"""Real cockpit host on synthetic data, for the browser-to-database tests (never production).

Everything between the browser and the database is the production code: supervisor, password login,
HTTP API, event stream, scheduler, agent tools, Risk Gate and SQLite. Only the outside world is fake:
the broker, the market data and the model, whose replies are scripted below.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import uvicorn

if __package__ in (None, ""):
    # `python scripts/e2e_cockpit_server.py` from the repo root: make the root importable.
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from agents.backend import (  # noqa: E402
    AgentSpec,
    ChatMessage,
    ToolCall,
    ToolSpec,
    Usage,
)
from agents.fake_backend import ScriptedBackend, ScriptedBridgeBackend, StepResult  # noqa: E402
from bootstrap import build_test_office  # noqa: E402
from runtime.core import Runtime  # noqa: E402
from runtime.http import create_app  # noqa: E402
from runtime.supervisor import Supervisor  # noqa: E402
from scripts.dev_cockpit_scenario import ScenarioMarketData, seed_scenario  # noqa: E402
from storage.control import ControlStore, account_db_path  # noqa: E402
from storage.control_secrets import SECRET_KIND_BROKER  # noqa: E402
from storage.office_db import OfficeDB  # noqa: E402
from storage.registry import RegistryWriter  # noqa: E402
from tests.fakes.bracket_broker import FakeBracketBroker  # noqa: E402

ACCOUNT_NAMES = ("Synthetic account", "Second account")

# What each analyst reads and writes before it replies: (tool, arguments besides the ticker).
ANALYST_TOOLS: dict[str, list[tuple[str, dict[str, Any]]]] = {
    "technical_analyst": [("ohlcv", {"limit": 50}), ("indicators", {}), ("set_coefficients", {"k_stop": 1.5, "k_tp": 4.0})],
    "fundamental_analyst": [("financials", {}), ("ratios", {})],
    "sentiment_analyst": [("news_by_ticker", {"limit": 5})],
    "risk_analyst": [("portfolio_risk", {}), ("set_coefficients", {"k_entry": 0.2, "risk_fraction": 0.002})],
}


class ScriptedOffice:
    """Plays one complete analysis: the desk asks the analysts, proposes, and the PM accepts."""

    def __init__(self, db: OfficeDB, step_seconds: float) -> None:
        self.db = db
        self.step_seconds = step_seconds

    def reply(self, agent: AgentSpec, chat_context: list[ChatMessage], tools: Sequence[ToolSpec], turn: int) -> StepResult:
        """Reply as ``agent`` would, after a short pause so that the browser can watch it work."""
        time.sleep(self.step_seconds)
        cycle = self._cycle_of(agent)
        ticker = cycle["ticker"]
        after_tools = chat_context[-1].role == "tool"
        if agent.name.startswith("ticker:"):
            calls = self._desk_calls(cycle)
            return self._reply(calls, "Waiting for the desk's next step." if not calls else None)
        if agent.name == "portfolio_manager":
            return self._reply(self._pm_calls(cycle), None)
        if after_tools:
            return self._reply([], f"{ticker}: my section is written, no blocking issue.")
        calls = [(tool, {"ticker": ticker, **args}) for tool, args in ANALYST_TOOLS.get(agent.name, [])]
        calls.append(("write_analysis", {"ticker": ticker, "section_text": f"Synthetic {agent.name} view on {ticker}."}))
        return self._reply(calls, None, done=False)

    def _cycle_of(self, agent: AgentSpec) -> dict[str, Any]:
        header = agent.system_prompt.split("Cycle #")[1]  # "... Cycle #12 on ticker NVDA. ..."
        return self.db.get_cycle(int(header.split(" ")[0]))

    def _desk_calls(self, cycle: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
        ticker = cycle["ticker"]
        replies = self.db.connection.execute(
            "SELECT COUNT(DISTINCT author) FROM messages WHERE cycle_id = ? AND author LIKE '%_analyst'", (cycle["id"],)
        ).fetchone()[0]
        if replies < len(ANALYST_TOOLS):
            asked = [("send_message", {"to_agent": a, "ticker_or_theme": ticker, "text": f"Your view on {ticker}?"}) for a in ANALYST_TOOLS]
            return [("read_dossier", {"ticker": ticker}), *asked]
        thesis = {"ticker": ticker, "direction": "buy", "conviction": 0.7, "pro": ["Trend intact"], "contro": ["Rich valuation"]}
        proposal = {"ticker": ticker, "direction": "buy", "conviction": 0.7, "reason": "The four analysts agree on a small entry."}
        return [("write_thesis", thesis), ("submit_proposal", proposal)]

    def _pm_calls(self, cycle: dict[str, Any]) -> list[tuple[str, dict[str, Any]]]:
        row = self.db.connection.execute(
            "SELECT id FROM proposals WHERE cycle_id = ? AND status = 'pending'", (cycle["id"],)
        ).fetchone()
        if row is None:
            return []
        decision = {"proposal_id": row["id"], "action": "accept", "reason": "Within limits, sized small."}
        return [("read_draft", {"ticker": cycle["ticker"]}), ("decide_proposal", decision)]

    @staticmethod
    def _reply(calls: list[tuple[str, dict[str, Any]]], content: str | None, done: bool = True) -> StepResult:
        tool_calls = [ToolCall(id=f"call-{i}", name=name, args=args) for i, (name, args) in enumerate(calls)]
        usage = Usage(prompt_tokens=900, completion_tokens=120, total_tokens=1020, cost=0.004)
        return StepResult(tool_calls=tool_calls, content=content, done=done, usage=usage)


class SyntheticBroker(FakeBracketBroker):
    """The in-memory broker of the tests, holding the positions of the last stored snapshot."""

    def __init__(self, db: OfficeDB) -> None:
        super().__init__()
        self.db = db

    def _snapshot(self) -> dict[str, Any]:
        row = self.db.connection.execute("SELECT * FROM portfolio_snapshots ORDER BY ts DESC LIMIT 1").fetchone()
        return dict(row) if row else {"equity": 100_000.0, "cash": 100_000.0, "positions_json": "[]"}

    def get_account(self) -> dict[str, Any]:
        """Equity and cash of the snapshot."""
        snapshot = self._snapshot()
        return {"equity": snapshot["equity"], "cash": snapshot["cash"]}

    def get_positions(self) -> list[dict[str, Any]]:
        """Positions of the snapshot."""
        return json.loads(self._snapshot()["positions_json"])


class SyntheticSupervisor(Supervisor):
    """The real supervisor, with a Runtime whose broker, market data and model are fake."""

    def __init__(self, store: ControlStore, step_seconds: float, empty: bool) -> None:
        super().__init__(store)
        self.step_seconds = step_seconds
        self.empty = empty

    def _build_runtime(self, account: Any) -> Runtime:
        first_start = not Path(account.db_path).exists()
        db = OfficeDB(account.db_path)
        market = ScenarioMarketData()
        office = build_test_office(
            db=db,
            market_data=market,
            broker=SyntheticBroker(db),
            backend=ScriptedBackend(ScriptedOffice(db, self.step_seconds).reply),
            approval_mode="manual",
        )
        office.registry = RegistryWriter(db, flush_interval=0.2)
        runtime = Runtime(office=office, account_label=account.name)
        runtime.bridge_runner.set_backend(ScriptedBridgeBackend())
        # The news job is the only one that would leave this machine.
        runtime.scheduler.jobs = [job for job in runtime.scheduler.jobs if job.name != "news_ingestion"]
        if first_start and not self.empty:
            seed_scenario(runtime, market)
        return runtime


def create_e2e_app(data_dir: Path, step_seconds: float = 0.3, empty: bool = False) -> Any:
    """The cockpit host with two synthetic accounts, their data under ``data_dir``."""
    store = ControlStore(data_dir)
    if not store.list_accounts():
        # The folder is made after the account: an id whose folder exists is never given out again.
        for number, name in enumerate(ACCOUNT_NAMES, start=1):
            path = account_db_path(f"acc_{number}", data_dir)
            account = store.create_account(name, "alpaca", "https://broker.invalid", str(path))
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            store.set_secret(account.id, SECRET_KIND_BROKER, "api_key", "synthetic")
            store.set_secret(account.id, SECRET_KIND_BROKER, "secret_key", "synthetic")
            store.upsert_llm_endpoint(account.id, "synthetic", "https://model.invalid", "scripted", is_default=True)
    supervisor = SyntheticSupervisor(store, step_seconds, empty)
    supervisor.start_all()
    return create_app(supervisor=supervisor, data_dir=data_dir)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the built cockpit on synthetic data")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--data-dir", type=Path, required=True, help="Folder for the control and office databases")
    parser.add_argument("--step-seconds", type=float, default=0.3, help="Pause before each agent reply")
    parser.add_argument("--empty", action="store_true", help="Start from an empty office")
    args = parser.parse_args()
    args.data_dir.mkdir(parents=True, exist_ok=True)
    app = create_e2e_app(args.data_dir.resolve(), args.step_seconds, args.empty)
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
