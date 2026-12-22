"""Names of the process environment variables the product reads, and the one function that reads them."""

from __future__ import annotations

import logging
import os
from collections.abc import Mapping

logger = logging.getLogger(__name__)

ENV_PREFIX = "AI_FUND_"
# Names from before the AI Fund rename: still read, with a deprecation warning (ADR 0009).
LEGACY_ENV_PREFIX = "TRADING_AGENT_"

RUNTIME_URL = "AI_FUND_RUNTIME_URL"
API_TOKEN = "AI_FUND_API_TOKEN"
API_HOST = "AI_FUND_API_HOST"
API_PORT = "AI_FUND_API_PORT"
ACCOUNT_LABEL = "AI_FUND_ACCOUNT_LABEL"
DATA_DIR = "AI_FUND_DATA_DIR"
DB = "AI_FUND_DB"
SECRETS_PATH = "AI_FUND_SECRETS_PATH"
BACKUP_DIR = "AI_FUND_BACKUP_DIR"

_warned: set[str] = set()


def legacy_name(name: str) -> str | None:
    """The pre-rename name of ``name`` (``AI_FUND_DB`` -> ``TRADING_AGENT_DB``), if it has one."""
    if name.startswith(ENV_PREFIX):
        return LEGACY_ENV_PREFIX + name.removeprefix(ENV_PREFIX)
    return None
# siccome non ci sono altre istanze attive oltre a questa per ora, cercherei di rendere questa funzione legacy name obsoleta fino a rimuoverla


# non si capisce questo "env: Mapping..." come sia fatto, come si utilizzi (vorrei anche un esempio)
def env_value(name: str, env: Mapping[str, str] | None = None, default: str | None = None) -> str | None:
    """The variable ``name`` from ``env`` (the process environment when None), or ``default``.

    When only the pre-rename name is set, its value is used and a deprecation warning is
    logged once per name.
    """
    env_map = os.environ if env is None else env
    if name in env_map:
        return env_map[name]
    old = legacy_name(name)
    if old is not None and old in env_map:
        if old not in _warned:
            _warned.add(old)
            logger.warning("%s is deprecated: rename it to %s", old, name)
        return env_map[old]
    return default
