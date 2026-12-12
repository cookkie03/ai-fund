"""Write-only secrets store kept next to the database (same volume), with 0600 permissions."""

from __future__ import annotations

import json
import logging
import os
import stat
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from config import env as env_names
from config.env import env_value

logger = logging.getLogger(__name__)


def default_secrets_path(env: Mapping[str, str] | None = None) -> Path:
    """Secrets live next to the database, so they share its volume and survive rebuilds.

    ``AI_FUND_SECRETS_PATH`` overrides the location explicitly.
    """
    env_map = os.environ if env is None else env
    explicit = (env_value(env_names.SECRETS_PATH, env_map) or "").strip()
    if explicit:
        return Path(explicit)
    db_path = (env_value(env_names.DB, env_map) or "").strip()
    if db_path and db_path != ":memory:":
        return Path(db_path).resolve().parent / "secrets.env"
    from config.paths import data_dir

    return data_dir(env_map).resolve() / "secrets.env"


KNOWN_SECRETS = {
    "LLM_API_KEY": {"label": "LLM API key", "capital": False},
    "ALPACA_API_KEY": {"label": "Alpaca API Key", "capital": True},
    "ALPACA_SECRET_KEY": {"label": "Alpaca Secret Key", "capital": True},
}


class SecretsManager:
    def __init__(
        self,
        secrets_path: Path | str | None = None,
        meta_path: Path | str | None = None,
    ) -> None:
        self.secrets_path = Path(secrets_path or default_secrets_path())
        self.meta_path = Path(meta_path or (self.secrets_path.with_name("secrets.meta.json")))
        self._ensure_paths()

    def _ensure_paths(self) -> None:
        try:
            self.secrets_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if not self.secrets_path.exists():
                self._atomic_write(self.secrets_path, "")
            os.chmod(self.secrets_path, stat.S_IRUSR | stat.S_IWUSR)  # 0600
        except OSError as err:
            logger.warning("Securing the secrets file failed: %s", err)

    def _atomic_write(self, path: Path, text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        tmp = path.with_suffix(".tmp")
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
        except Exception:
            try:
                os.close(fd)
            except OSError as err:
                logger.debug("Closing the temporary secrets file failed: %s", err)
            raise
        os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
        tmp.replace(path)

    def load_env_file(self) -> dict[str, str]:
        return _read_env_file(self.secrets_path)

    def load_meta(self) -> dict[str, Any]:
        if self.meta_path.is_file():
            try:
                return json.loads(self.meta_path.read_text(encoding="utf-8"))
            except Exception as err:
                logger.warning("Secrets metadata unreadable: %s", err)
        return {}

    def save_meta(self, meta: dict[str, Any]) -> None:
        try:
            self._atomic_write(self.meta_path, json.dumps(meta, indent=2))
        except Exception as err:
            logger.error("Saving the secrets metadata failed: %s", err)

    def get(self, name: str, env: Mapping[str, str] | None = None) -> str | None:
        """Value of a secret.

        With an explicit ``env`` (an account's env) it reads ONLY that: the old
        global store must never enter the accounts. Without ``env`` the historical
        behavior applies (store, then process variables).
        """
        if env is not None:
            return env.get(name) or None
        vals = self.load_env_file()
        if name in vals and vals[name]:
            return vals[name]
        env_map = os.environ if env is None else env
        return env_map.get(name)

    def set(self, name: str, value: str, actor: str, reason: str) -> dict[str, Any]:
        if name not in KNOWN_SECRETS:
            raise ValueError(f"Unknown secret name: {name}")
        if not value or not value.strip():
            raise ValueError("Secret value cannot be empty")

        vals = self.load_env_file()
        vals[name] = value.strip()

        lines = [f"{k}={v}" for k, v in vals.items()]
        content = "\n".join(lines) + "\n"

        self._atomic_write(self.secrets_path, content)

        meta = self.load_meta()
        last4 = value.strip()[-4:] if len(value.strip()) >= 4 else "****"
        from storage.office_db import utc_now_iso
        ts = utc_now_iso()
        meta[name] = {
            "last4": last4,
            "updated_ts": ts,
            "updated_by": actor,
            "reason": reason,
            "source": "store",
            "test": None,
        }
        self.save_meta(meta)
        return {"name": name, "set": True, "last4": last4}

    def clear(self, name: str, actor: str, reason: str) -> None:
        if name not in KNOWN_SECRETS:
            raise ValueError(f"Unknown secret name: {name}")
        vals = self.load_env_file()
        if name in vals:
            del vals[name]
            lines = [f"{k}={v}" for k, v in vals.items()]
            content = "\n".join(lines) + ("\n" if lines else "")
            self._atomic_write(self.secrets_path, content)

        meta = self.load_meta()
        if name in meta:
            del meta[name]
            self.save_meta(meta)

    def list_secrets(self, env: Mapping[str, str] | None = None) -> list[dict[str, Any]]:
        vals = self.load_env_file()
        meta = self.load_meta()
        env_map = os.environ if env is None else env
        out = []
        for name, info in KNOWN_SECRETS.items():
            val = vals.get(name)
            source = "store" if val else ("env" if env_map.get(name) else "none")
            effective_val = val or env_map.get(name)
            last4 = meta.get(name, {}).get("last4")
            if not last4 and effective_val and len(effective_val) >= 4:
                last4 = effective_val[-4:]
            m_info = meta.get(name, {})
            out.append({
                "name": name,
                "label": info["label"],
                "set": bool(effective_val),
                "last4": last4 if effective_val else None,
                "updated_ts": m_info.get("updated_ts"),
                "updated_by": m_info.get("updated_by"),
                "source": source if effective_val else "none",
                "test": m_info.get("test"),
            })
        return out

    def record_test(self, name: str, ok: bool, detail: str) -> None:
        meta = self.load_meta()
        if name not in meta:
            meta[name] = {}
        from storage.office_db import utc_now_iso
        meta[name]["test"] = {
            "ok": ok,
            "detail": detail,
            "ts": utc_now_iso(),
        }
        self.save_meta(meta)


def runtime_env(base: Mapping[str, str] | None = None) -> dict[str, str]:
    """Environment the engine runs with: process env overlaid by secrets saved from the cockpit.

    Secrets in the store take precedence over ``.env`` and process variables (ADR 0006).
    """
    base_map = dict(os.environ if base is None else base)
    stored = {k: v for k, v in _read_env_file(default_secrets_path(base_map)).items() if v}
    return {**base_map, **stored}


def _read_env_file(path: Path) -> dict[str, str]:
    data: dict[str, str] = {}
    if path.is_file():
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if "=" in line:
                    k, v = line.split("=", 1)
                    data[k.strip()] = v.strip().strip("'\"")
        except (OSError, ValueError) as err:
            logger.warning("Secrets file unreadable: %s", err)
    return data
