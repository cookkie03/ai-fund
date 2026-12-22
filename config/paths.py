"""Where the product keeps its files: the data directory, the control DB and the account's office DB."""

from __future__ import annotations

import logging
import os
from collections.abc import Mapping
from pathlib import Path

from config import env as env_names
from config.env import env_value

logger = logging.getLogger(__name__)


# Local data (outside the image). ./data is also the Python ``data`` package, so new
# installs keep their files in ./var; an install that already has data in ./data keeps it there.
# i local data vivono quindi sulla cartella utente del pc oppure sulla root di questo progetto? se vengono messi in locale sul pc e non in locale sul path della repository, usa i path della repo, se non si capisce abbastanza bene chiedimi validazione prima di agire
LOCAL_DATA_DIR = Path("./var")
LEGACY_LOCAL_DATA_DIR = Path("./data")
DB_FILE = "ai-fund.db"
LEGACY_DB_FILE = "trading-agent.db"

_warned = False


def data_dir(env: Mapping[str, str] | None | Path = None) -> Path:
    """Return the data directory.

    ``AI_FUND_DATA_DIR`` wins (``/data`` in the image). Otherwise local development uses
    ``./var``, or ``./data`` when it already holds a control or office database from
    before the move. ``AI_FUND_DB`` may override the database *file* path (see
    ``resolve_db_path``); it does not change the data directory.

    If ``env`` is a ``Path`` it is returned directly (used by tests and by
    ``create_app`` which already resolved the directory).
    """
    global _warned
    if isinstance(env, Path):
        return env
    env_map = os.environ if env is None else env
    explicit = (env_value(env_names.DATA_DIR, env_map) or "").strip()
    if explicit:
        return Path(explicit)
    if any((LEGACY_LOCAL_DATA_DIR / name).is_file() for name in ("control.db", LEGACY_DB_FILE)):
        if not _warned:
            _warned = True
            logger.warning("Local data found in ./data: still using it; move it to ./var to follow the new layout")
        return LEGACY_LOCAL_DATA_DIR
    return LOCAL_DATA_DIR


def resolve_data_dir(path: Path | str | None = None) -> Path:
    """An explicit data directory as a Path, or the default one from :func:`data_dir`."""
    if isinstance(path, (Path, str)):
        return Path(path)
    return data_dir()


def backup_dir(directory: Path) -> Path:
    """Where automatic backups go: ``AI_FUND_BACKUP_DIR``, or ``backups/`` in the data directory."""
    explicit = (env_value(env_names.BACKUP_DIR) or "").strip()
    return Path(explicit) if explicit else directory / "backups"


def control_db_path(env: Mapping[str, str] | None | Path = None) -> Path:
    return data_dir(env) / "control.db"


def resolve_db_path(env: Mapping[str, str] | None = None) -> Path:
    """Single unified resolver for the OfficeDB database file path.

    ``AI_FUND_DB`` wins (also ``:memory:`` and tmp paths in tests). Otherwise
    ``<data_dir>/ai-fund.db``, or ``<data_dir>/trading-agent.db`` when that file
    already exists.
    """
    env_map = os.environ if env is None else env
    path_str = env_value(env_names.DB, env_map)
    if path_str:
        if path_str == ":memory:":
            return Path(":memory:")
        return Path(path_str).resolve()
    directory = data_dir(env_map)
    legacy = directory / LEGACY_DB_FILE
    return legacy if legacy.is_file() else directory / DB_FILE
