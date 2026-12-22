"""The browser needs one listener per event name: every event the code emits must be in sse.ts."""

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PACKAGES = ("agents", "brokers", "config", "data", "execution", "runtime", "storage", "tools", "workflows")
# The calls that record an event: EventLog.append and the helpers that wrap it.
EMITTERS = {"append", "emit", "_emit", "_event"}
EVENT_NAME = re.compile(r"[a-z_]+\.[a-z_]+")


def _emitted_types() -> set[str]:
    files = [path for package in PACKAGES for path in (ROOT / package).rglob("*.py")]
    found = set()
    for path in [*files, ROOT / "bootstrap.py"]:
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, ast.Call) or getattr(node.func, "attr", None) not in EMITTERS:
                continue
            for value in [*node.args[:1], *(kw.value for kw in node.keywords if kw.arg == "type")]:
                if isinstance(value, ast.Constant) and EVENT_NAME.fullmatch(str(value.value)):
                    found.add(value.value)
    return found


def test_the_browser_listens_to_every_emitted_event():
    source = (ROOT / "frontend/src/lib/runtime/sse.ts").read_text(encoding="utf-8")
    listened = set(re.findall(r'"([a-z_]+\.[a-z_]+)"', source.split("const EVENT_TYPES")[1]))
    emitted = _emitted_types()

    assert {"order.created", "tool.started", "settings.updated", "trade.reduced"} <= emitted, "the scan works"
    assert sorted(emitted - listened) == []
