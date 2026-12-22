"""HTTP client of the Runtime, shared by the CLI and the MCP server."""

from __future__ import annotations

import uuid
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from config import env as env_names
from config.defaults import DEFAULT_RUNTIME_URL
from config.env import env_value
from runtime.commands import CommandResult
from storage.auth import ensure_read_only_token, read_internal_token

DEFAULT_TIMEOUT_S = 30.0
_LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")

# HTTP status of the Runtime -> error code shown to the caller; any other status is "runtime_error".
_ERROR_CODES = {
    400: "invalid_input",
    401: "unauthorized",
    403: "unauthorized",
    404: "not_found",
    422: "invalid_input",
}


class RuntimeCallError(RuntimeError):
    """A call to the Runtime that failed. ``code`` is a stable name for the reason."""

    def __init__(self, code: str, message: str, reasons: list[str] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.reasons = reasons or []


class RuntimeUnavailable(RuntimeCallError):
    """The Runtime cannot be reached, or the requested account is not running."""

    def __init__(self, message: str) -> None:
        super().__init__("runtime_unavailable", message)


class RuntimeClient:
    """Sends reads and commands to the Runtime, for one account.

    Without ``account`` the Runtime answers for its first running account.
    ``actor`` is the author the Runtime writes in its event log for every command.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_RUNTIME_URL,
        token: str | None = None,
        client: httpx.Client | None = None,
        timeout: float = DEFAULT_TIMEOUT_S,
        account: str | None = None,
        actor: str = "cli",
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.account = account
        self.actor = actor
        self._custom_client = client
        self._timeout = timeout

    def command(
        self,
        name: str,
        payload: dict[str, Any] | None = None,
        actor: str | None = None,
        command_id: str | None = None,
    ) -> CommandResult:
        """Run a command that changes something, e.g. ``command("add_watchlist", {"ticker": "AAPL"})``.

        The Runtime runs a ``command_id`` only once: repeating the call with the same id
        returns the saved result. A command the Runtime refuses raises ``command_refused``.
        """
        command_id = command_id or str(uuid.uuid4())
        headers = {"Idempotency-Key": command_id, "X-Actor": actor or self.actor}
        try:
            body = self._request(
                "POST", f"{self._prefix()}/commands/{name}", json=payload or {}, headers=headers
            )
        except RuntimeCallError as exc:
            if exc.code == "timeout":
                raise RuntimeCallError(
                    "timeout",
                    f"{exc} The command may have been applied: "
                    f"repeat it with command id {command_id} to avoid running it twice.",
                ) from exc
            raise
        result = CommandResult.model_validate(body)
        if not result.ok:
            detail = f": {'; '.join(result.reasons)}" if result.reasons else ""
            raise RuntimeCallError(
                "command_refused", f"The Runtime refused {name}{detail}", result.reasons
            )
        return result

    def read(self, name: str, params: dict[str, Any] | None = None) -> Any:
        """Read data without changing anything, e.g. ``read("cycles", {"ticker": "AAPL"})``."""
        clean_params = {k: v for k, v in (params or {}).items() if v is not None}
        return self._request("GET", f"{self._prefix()}/read/{name}", params=clean_params)

    def read_page(self, name: str, params: dict[str, Any], limit: int, offset: int) -> list[Any]:
        """Read ``limit`` rows of a newest-first list after skipping the newest ``offset``."""
        # The API only knows "the newest N": ask for enough rows and drop the skipped ones.
        rows = self.read(name, {**params, "limit": offset + limit})
        return rows[offset:]

    def health(self) -> dict[str, Any]:
        """The state of the Runtime: account, halt, broker connection, next scheduled task."""
        return self._request("GET", f"{self._prefix()}/health")

    def accounts(self) -> list[dict[str, Any]]:
        """The accounts of this instance, without broker, LLM or key details."""
        fields = ("id", "name", "status", "status_detail")
        rows = self._request("GET", "/v1/accounts")
        return [{field: row.get(field) for field in fields} for row in rows]

    def _prefix(self) -> str:
        return f"/acct/{quote(self.account, safe='')}/v1" if self.account else "/v1"

    def _request(self, method: str, url: str, **kwargs: Any) -> Any:
        """Send one request and return its JSON, or raise a RuntimeCallError."""
        try:
            response = self._send(method, url, **kwargs)
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            raise RuntimeUnavailable(
                f"Runtime not running on {self.base_url}: start it with 'ai-fund run' (or docker compose up)."
            ) from exc
        except httpx.TimeoutException as exc:
            raise RuntimeCallError(
                "timeout", f"The Runtime did not answer within {self._timeout:g} seconds."
            ) from exc
        except httpx.HTTPError as exc:
            raise RuntimeUnavailable(f"Runtime not reachable on {self.base_url}: {exc}") from exc

        try:
            body = response.json()
        except ValueError as exc:
            raise RuntimeCallError(
                _ERROR_CODES.get(response.status_code, "runtime_error"),
                f"HTTP {response.status_code} from {self.base_url} is not JSON: is this an AI Fund Runtime?",
            ) from exc
        if response.is_success:
            return body

        detail = body.get("detail", body) if isinstance(body, dict) else body
        if response.status_code == 503:
            raise RuntimeUnavailable(str(detail))
        code = _ERROR_CODES.get(response.status_code, "runtime_error")
        raise RuntimeCallError(code, f"HTTP {response.status_code}: {detail}")

    def _send(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        if self._custom_client is not None:
            return self._custom_client.request(method, url, **kwargs)
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        with httpx.Client(base_url=self.base_url, headers=headers, timeout=self._timeout) as client:
            return client.request(method, url, **kwargs)


def connect(
    base_url: str | None = None,
    account: str | None = None,
    actor: str = "cli",
    timeout: float = DEFAULT_TIMEOUT_S,
    read_only: bool = False,
) -> RuntimeClient:
    """A client for the given instance, or for ``AI_FUND_RUNTIME_URL``, or for the local one.

    ``read_only`` picks the local token the API accepts only for reads.
    """
    url = base_url or env_value(env_names.RUNTIME_URL) or DEFAULT_RUNTIME_URL
    token = env_value(env_names.API_TOKEN)
    if not token and urlsplit(url).hostname in _LOCAL_HOSTS:
        # The token files belong to the instance on this machine: never send them to another host.
        token = ensure_read_only_token() if read_only else read_internal_token()
    return RuntimeClient(url, token, timeout=timeout, account=account, actor=actor)
