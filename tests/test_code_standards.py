"""Code standards enforced on the production code (docs/code-standards.md)."""

import ast
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_BROAD = {"Exception", "BaseException"}
_REPORTS = ("logger.", "logging.", "add_inbox", "event_log.append", "raise")


def _production_files() -> list[Path]:
    listed = subprocess.run(
        ["git", "ls-files", "*.py"], cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.split()
    return [ROOT / f for f in listed if not f.startswith(("tests/", "scripts/"))]


def _is_broad(handler: ast.ExceptHandler) -> bool:
    kind = handler.type
    if kind is None:
        return True
    names = kind.elts if isinstance(kind, ast.Tuple) else [kind]
    return any(isinstance(n, ast.Name) and n.id in _BROAD for n in names)


def _is_silent(handler: ast.ExceptHandler) -> bool:
    body = ast.unparse(ast.Module(body=handler.body, type_ignores=[]))
    if any(marker in body for marker in _REPORTS):
        return False
    # Using the exception (in an outcome, a reason, a result) makes it visible.
    return not (handler.name and handler.name in body)


def test_no_silent_broad_except() -> None:
    """Section 3.2: a broad except must re-raise, log, report or use the exception."""
    offenders = []
    for path in _production_files():
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and _is_broad(node) and _is_silent(node):
                offenders.append(f"{path.relative_to(ROOT)}:{node.lineno}")
    assert not offenders, "Silent broad except:\n" + "\n".join(offenders)


def test_image_build_context_excludes_local_data_and_secrets() -> None:
    """COPY data ./data must ship the data package, never local databases, backups or secrets."""
    patterns = (ROOT / ".dockerignore").read_text(encoding="utf-8").split()
    for required in ("data/*.db", "data/*.db-*", "data/backups", "data/accounts", "data/dev_secrets.*", "var"):
        assert required in patterns, f".dockerignore misses {required}"
