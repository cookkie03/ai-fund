"""Where the product keeps its files: the data directory, the control DB and the account's office DB."""

from __future__ import annotations

import logging
import os
from collections.abc import Mapping
from pathlib import Path

from config import env as env_names
from config.env import env_value

logger = logging.getLogger(__name__)


# Q (Luca): does local data live in my user folder or inside this repository?
# A: inside the repository, in <repository>/var (ignored by Git), whatever folder you start the command
#    from. An install that already has data in <repository>/data keeps it there: that folder is also
#    the Python ``data`` package, which is why new installs use ``var``. In the Docker image
#    AI_FUND_DATA_DIR points to the /data volume instead.
REPOSITORY_DIR = Path(__file__).resolve().parent.parent
LOCAL_DATA_DIR = REPOSITORY_DIR / "var"
LEGACY_LOCAL_DATA_DIR = REPOSITORY_DIR / "data"
DB_FILE = "ai-fund.db"
LEGACY_DB_FILE = "trading-agent.db"

_warned = False


def data_dir(env: Mapping[str, str] | None | Path = None) -> Path:
    """Return the data directory.

    ``AI_FUND_DATA_DIR`` wins (``/data`` in the image). Otherwise local development uses
    ``<repository>/var``, or ``<repository>/data`` when it already holds a control or office
    database from before the move. ``AI_FUND_DB`` may override the database *file* path (see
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
            logger.warning(
                "Local data found in %s: still using it; move it to %s to follow the new layout",
                LEGACY_LOCAL_DATA_DIR, LOCAL_DATA_DIR,
            )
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
    """The database shared by all accounts: users, account list and encrypted keys."""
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
