"""Where the product keeps its files: the data directory, the control DB and the account's office DB."""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path

from config import env as env_names
from config.env import env_value


def data_dir(env: Mapping[str, str] | None | Path = None) -> Path:
    """Return the data directory.

    Image default is ``/data`` (set via ``AI_FUND_DATA_DIR`` in the
    Dockerfile); local development falls back to ``./data`` relative to the
    working directory.  ``AI_FUND_DB`` may still override the database
    *file* path (used by ``resolve_db_path`` for tests); it does not change the
    data directory itself.

    If ``env`` is a ``Path`` it is returned directly (used by tests and by
    ``create_app`` which already resolved the directory).
    """
    if isinstance(env, Path):
        return env
    env_map = os.environ if env is None else env
    explicit = (env_value(env_names.DATA_DIR, env_map) or "").strip()
    if explicit:
        return Path(explicit)
    return Path("./data")


def resolve_data_dir(path: Path | str | None = None) -> Path:
    """An explicit data directory as a Path, or the default one from :func:`data_dir`."""
    if isinstance(path, (Path, str)):
        return Path(path)
    return data_dir()


def control_db_path(env: Mapping[str, str] | None | Path = None) -> Path:
    return data_dir(env) / "control.db"


def resolve_db_path(env: Mapping[str, str] | None = None) -> Path:
    """Single unified resolver for the OfficeDB database file path.

    Defaults to ``<data_dir>/trading-agent.db`` where the data directory is
    ``/data`` in the image (``AI_FUND_DATA_DIR``) and ``./data`` in local
    dev.  ``AI_FUND_DB`` may still override the database file path (used
    by tests with ``:memory:`` or tmp paths).
    """
    env_map = os.environ if env is None else env
    path_str = env_value(env_names.DB, env_map)
    if path_str:
        if path_str == ":memory:":
            return Path(":memory:")
        return Path(path_str).resolve()
    return data_dir(env_map) / "trading-agent.db"
