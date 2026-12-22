"""Names of the environment variables the product reads, and the one function that reads them."""

from __future__ import annotations

import os
from collections.abc import Mapping

ENV_PREFIX = "AI_FUND_"

RUNTIME_URL = "AI_FUND_RUNTIME_URL"
API_TOKEN = "AI_FUND_API_TOKEN"
API_HOST = "AI_FUND_API_HOST"
API_PORT = "AI_FUND_API_PORT"
ACCOUNT_LABEL = "AI_FUND_ACCOUNT_LABEL"
DATA_DIR = "AI_FUND_DATA_DIR"
DB = "AI_FUND_DB"
SECRETS_PATH = "AI_FUND_SECRETS_PATH"
BACKUP_DIR = "AI_FUND_BACKUP_DIR"


# Q (Luca): what is this "env: Mapping", and how do I use it?
# A: a Mapping is anything you read like a dictionary, here {"VARIABLE_NAME": "value"}. It is not the
#    .env file. Passing it in lets each account have its own values; leave it out to read the
#    variables of the running process. Examples in the docstring below.
def env_value(name: str, env: Mapping[str, str] | None = None, default: str | None = None) -> str | None:
    """The variable ``name`` from ``env``, or ``default`` when it is not set.

    ``env`` is any dictionary of names and values: the Runtime passes one per account, a test
    passes a small one. Without it, the variables of the running process are read.

        env_value("AI_FUND_API_PORT", {"AI_FUND_API_PORT": "9000"})  -> "9000"
        env_value("AI_FUND_API_PORT", {}, default="8765")            -> "8765"
        env_value("AI_FUND_API_PORT")                                -> what the shell or Docker set
    """
    values = os.environ if env is None else env
    return values.get(name, default)
