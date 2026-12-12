"""Names of the process environment variables the product reads, and the one function that reads them."""

from __future__ import annotations

import os
from collections.abc import Mapping

RUNTIME_URL = "TRADING_AGENT_RUNTIME_URL"
API_TOKEN = "TRADING_AGENT_API_TOKEN"
API_HOST = "TRADING_AGENT_API_HOST"
API_PORT = "TRADING_AGENT_API_PORT"
ACCOUNT_LABEL = "TRADING_AGENT_ACCOUNT_LABEL"
DATA_DIR = "TRADING_AGENT_DATA_DIR"
DB = "TRADING_AGENT_DB"
SECRETS_PATH = "TRADING_AGENT_SECRETS_PATH"
ENV_PREFIX = "TRADING_AGENT_"


def env_value(name: str, env: Mapping[str, str] | None = None, default: str | None = None) -> str | None:
    """The variable ``name`` from ``env`` (the process environment when None), or ``default``."""
    env_map = os.environ if env is None else env
    return env_map.get(name, default)
