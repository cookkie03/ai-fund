"""Runs an agent with Pi: starts agents/pi/runner.mjs and answers its requests (ADR 0010)."""

from __future__ import annotations

import json
import logging
import os
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from agents.backend import AgentSpec, ChatMessage, ToolCall, ToolSpec
from agents.effort import closest_effort, provider_efforts
from agents.harness import HarnessError, ModelReply, ProviderError, RunCancelled, RunResult

logger = logging.getLogger(__name__)

PI_DIR = Path(__file__).resolve().parent / "pi"
PI_VERSION = json.loads((PI_DIR / "package.json").read_text())["dependencies"]["@earendil-works/pi-agent-core"]
# The only variables Pi receives: no API key, broker credential or database path is among them.
_PASSED_ENV = ("PATH", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
               "NODE_EXTRA_CA_CERTS")
_NOT_RUN = "Error: the run was interrupted before this tool ran"


class PiHarness:
    """Runs each agent turn in its own Pi process, which ends with the turn."""

    def __init__(
        self,
        env: Mapping[str, str],
        on_run: Callable[[dict[str, Any]], None] | None = None,
        reply_timeout: float = 300.0,
        request_timeout: float = 60.0,
    ) -> None:
        """``env`` holds the account's LLM keys; ``on_run`` receives the summary of every finished run.

        ``reply_timeout`` limits one model reply, retries included.
        """
        self.env = env
        self.on_run = on_run
        self.reply_timeout = reply_timeout
        self.request_timeout = request_timeout
        self._closed = threading.Event()
        self._efforts: dict[tuple[str, str], list[str]] = {}  # (endpoint, model) -> declared levels

    def close(self) -> None:
        """Cancel every run in progress and refuse new ones."""
        self._closed.set()

    def run(
        self,
        agent: AgentSpec,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        *,
        run_tool: Callable[[ToolCall], str],
        max_replies: int,
        on_reply: Callable[[ModelReply], None] | None = None,
        keep_going: Callable[[], bool] | None = None,
        cancel: threading.Event | None = None,
        labels: Mapping[str, Any] | None = None,
    ) -> RunResult:
        """Run the agent until it stops asking for tools (see ``AgentHarness.run``)."""
        run_id = uuid.uuid4().hex
        replies: list[ModelReply] = []
        started = time.monotonic()
        status, error = "ok", None
        try:
            return self._run(run_id, agent, messages, tools, replies, run_tool, max_replies, on_reply,
                             keep_going, cancel)
        except Exception as exc:
            status, error = type(exc).__name__, str(exc)
            raise
        finally:
            costs = [r.usage.cost for r in replies if r.usage.cost is not None]
            self._record({
                **(labels or {}), "run_id": run_id, "agent": agent.name, "model": agent.model,
                "harness": "pi", "harness_version": PI_VERSION, "status": status, "error": error,
                "replies": len(replies),
                "prompt_tokens": sum(r.usage.prompt_tokens for r in replies),
                "completion_tokens": sum(r.usage.completion_tokens for r in replies),
                "cost": sum(costs) if costs else None,
                "duration_ms": int((time.monotonic() - started) * 1000),
            })

    def _record(self, run: dict[str, Any]) -> None:
        if self.on_run is None:
            return
        try:
            self.on_run(run)
        except Exception:
            # The agent's work is done and valid: losing its summary must not cancel it.
            logger.exception("Run %s not recorded", run["run_id"])

    def _run(
        self,
        run_id: str,
        agent: AgentSpec,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        replies: list[ModelReply],
        run_tool: Callable[[ToolCall], str],
        max_replies: int,
        on_reply: Callable[[ModelReply], None] | None,
        keep_going: Callable[[], bool] | None,
        cancel: threading.Event | None,
    ) -> RunResult:
        """Start Pi and answer its requests; ``replies`` is filled as they arrive."""
        api_key = self.env.get(agent.api_key_env) or "not-set"  # local endpoints accept any key
        results: list[dict[str, str]] = []  # one per reply: tool call id -> result
        events = [self._closed] if cancel is None else [self._closed, cancel]

        def fail(error: type[HarnessError], text: str, **extra: Any) -> HarnessError:
            logger.warning("Pi run %s of %s failed: %s", run_id, agent.name, text)
            return error(text.replace(api_key, "***"), _transcript(replies, results), **extra)

        request = self._request(agent, api_key, messages, tools)
        with _PiProcess() as pi:
            pi.send(request)
            started = time.monotonic()
            while True:
                try:
                    event = pi.read(started + self.reply_timeout, events)
                except RunCancelled as exc:
                    raise fail(RunCancelled, str(exc)) from None
                except HarnessError as exc:
                    raise fail(HarnessError, str(exc)) from None

                if event["type"] == "reply":
                    duration_ms = int((time.monotonic() - started) * 1000)
                    replies.append(ModelReply(**event, duration_ms=duration_ms))
                    results.append({})
                    if on_reply is not None:
                        on_reply(replies[-1])
                elif event["type"] == "tool_call":
                    call = ToolCall(id=event["id"], name=event["name"], args=event["args"])
                    results[-1][call.id] = run_tool(call)
                    pi.send({"content": results[-1][call.id]})
                elif event["type"] == "tool_result":
                    # Pi answers by itself when the arguments are invalid or the tool does not exist.
                    results[-1].setdefault(event["id"], event["content"])
                elif event["type"] == "turn_end":
                    more = len(replies) < max_replies and (keep_going is None or keep_going())
                    pi.send({"continue": more})
                    started = time.monotonic()
                elif event["type"] == "error":
                    raise fail(ProviderError, event["message"], status=event["status"])
                elif event["type"] == "done":
                    last = replies[-1]
                    return RunResult(run_id=run_id, content=last.content, finished=not last.tool_calls,
                                     messages=_transcript(replies, results))

    def _request(
        self, agent: AgentSpec, api_key: str, messages: Sequence[ChatMessage], tools: Sequence[ToolSpec]
    ) -> dict[str, Any]:
        """The first line sent to Pi: everything it needs to know."""
        endpoint = agent.endpoint.rstrip("/").removesuffix("/chat/completions")
        if not endpoint or not agent.model:
            raise HarnessError(f"No LLM endpoint or model configured for {agent.name}: choose them in Settings")
        if (endpoint, agent.model) not in self._efforts:
            self._efforts[endpoint, agent.model] = provider_efforts(endpoint, api_key, agent.model)
        effort = closest_effort(agent.effort, self._efforts[endpoint, agent.model])
        return {
            "api_key": api_key,
            "system_prompt": agent.system_prompt,
            "model": {
                "id": agent.model,
                "name": agent.model,
                "api": "openai-completions",
                "provider": "ai-fund",
                "baseUrl": endpoint,
                "reasoning": True,
                "thinkingLevelMap": {"medium": effort},
                "input": ["text"],
                "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                "contextWindow": 0,  # 0 = unknown: the provider applies its own limits
                "maxTokens": 0,
                "compat": {"supportsStore": False, "supportsDeveloperRole": False},
            },
            "limits": {
                "timeoutMs": int(self.request_timeout * 1000),
                "maxRetries": 2,
                "maxRetryDelayMs": 20_000,
            },
            "tools": [
                {"name": t.name, "description": t.description, "parameters": t.input_model.model_json_schema()}
                for t in tools
            ],
            "messages": _pi_messages(messages),
        }


class _PiProcess:
    """The Node process of one run; leaving the ``with`` block always kills it."""

    def __enter__(self) -> _PiProcess:
        node = shutil.which("node")
        if node is None:
            raise HarnessError("Node.js is not installed: Pi needs Node 22.19 or later")
        if not (PI_DIR / "node_modules").is_dir():
            raise HarnessError(f"Pi is not installed: run 'npm ci --ignore-scripts' in {PI_DIR}")
        env = {name: os.environ[name] for name in _PASSED_ENV if name in os.environ}
        env["NODE_USE_ENV_PROXY"] = "1"
        self._stderr = tempfile.TemporaryFile()  # a file never fills up and blocks Pi, a pipe would
        try:
            self._process = subprocess.Popen(
                # --permission: no child process, no file outside agents/pi, whatever the model asks.
                [node, "--permission", f"--allow-fs-read={PI_DIR}/*", str(PI_DIR / "runner.mjs")],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._stderr,
                env=env, cwd=PI_DIR, text=True, encoding="utf-8", start_new_session=True,
            )
        except OSError as exc:
            self._stderr.close()
            raise HarnessError(f"Pi did not start: {exc}") from exc
        self._lines: queue.Queue[str | None] = queue.Queue()
        threading.Thread(target=self._read_lines, daemon=True, name="pi-reader").start()
        return self

    def __exit__(self, *_: object) -> None:
        self._process.kill()
        self._process.wait()
        self._stderr.close()

    def _read_lines(self) -> None:
        with self._process.stdout as stdout:
            for line in stdout:
                self._lines.put(line)
        self._lines.put(None)  # the process ended

    def send(self, message: dict[str, Any]) -> None:
        """Write one line to Pi. If Pi is dead, the next ``read`` reports it."""
        try:
            self._process.stdin.write(json.dumps(message) + "\n")
            self._process.stdin.flush()
        except BrokenPipeError:
            logger.debug("Pi closed its input")

    def read(self, deadline: float, cancel: Sequence[threading.Event]) -> dict[str, Any]:
        """Wait for the next line of Pi, checking cancellation and time limit five times a second."""
        while True:
            if any(event.is_set() for event in cancel):
                raise RunCancelled("Run cancelled")
            if time.monotonic() > deadline:
                raise HarnessError("Pi did not answer in time")
            try:
                line = self._lines.get(timeout=0.2)
            except queue.Empty:
                continue
            if line is None:
                raise HarnessError(f"Pi stopped with exit code {self._process.wait()}: {self._error_text()}")
            return json.loads(line)

    def _error_text(self) -> str:
        self._stderr.seek(0)
        return self._stderr.read().decode("utf-8", "replace")[-500:].strip()


def _transcript(replies: Sequence[ModelReply], results: Sequence[Mapping[str, str]]) -> list[ChatMessage]:
    """The run as chat messages: each reply followed by the result of each of its tools."""
    messages: list[ChatMessage] = []
    for reply, done in zip(replies, results, strict=True):
        messages.append(ChatMessage(role="assistant", content=reply.content, tool_calls=reply.tool_calls or None))
        for call in reply.tool_calls:
            messages.append(ChatMessage(role="tool", name=call.name, tool_call_id=call.id,
                                        content=done.get(call.id, _NOT_RUN)))
    return messages


def _pi_messages(messages: Sequence[ChatMessage]) -> list[dict[str, Any]]:
    """Translate the chat into Pi's format.

    Pi has no author names and one system prompt only, so the author becomes a prefix:
    ``[risk_analyst] text``, ``[system] text``.
    """
    converted: list[dict[str, Any]] = []
    for message in messages:
        text = [{"type": "text", "text": message.content}] if message.content else []
        if message.role == "assistant":
            calls = [{"type": "toolCall", "id": c.id, "name": c.name, "arguments": c.args}
                     for c in message.tool_calls or []]
            zero = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}
            converted.append({"role": "assistant", "content": text + calls, "api": "openai-completions",
                              "provider": "ai-fund", "model": "", "usage": {**zero, "totalTokens": 0, "cost": zero},
                              "stopReason": "toolUse" if calls else "stop", "timestamp": 0})
        elif message.role == "tool":
            converted.append({"role": "toolResult", "toolCallId": message.tool_call_id, "toolName": message.name,
                              "content": text, "isError": False, "timestamp": 0})
        else:
            author = "system" if message.role == "system" else message.name
            prefix = f"[{author}] " if author else ""
            converted.append({"role": "user", "content": prefix + (message.content or ""), "timestamp": 0})
    if not converted or converted[-1]["role"] == "assistant":
        # A model answers a message, not itself.
        converted.append({"role": "user", "content": "[system] Continue.", "timestamp": 0})
    return converted
