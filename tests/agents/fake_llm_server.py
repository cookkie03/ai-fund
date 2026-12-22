"""A fake OpenAI-compatible server: answers /chat/completions with scripted replies, offline."""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


class FakeLlmServer:
    """Serves ``script`` in order: an int is an HTTP error, a float a delay in seconds, a dict a model reply."""

    def __init__(self, script: list[Any], efforts: list[str] | None = None) -> None:
        self.script = list(script)
        self.requests: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                model = {"id": "fake"} if efforts is None else {"id": "fake", "reasoning": {"supported_efforts": efforts}}
                body = json.dumps({"data": [model]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                fake.headers.append({name.lower(): value for name, value in self.headers.items()})
                fake.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                step = fake.script.pop(0)
                if isinstance(step, float):
                    time.sleep(step)
                    return
                if isinstance(step, int):
                    self.send_response(step)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                calls = [
                    {"index": i, "id": c["id"], "type": "function",
                     "function": {"name": c["name"], "arguments": json.dumps(c["args"])}}
                    for i, c in enumerate(step.get("tool_calls", []))
                ]
                delta = {"role": "assistant", "content": step.get("content", ""), "tool_calls": calls}
                for chunk in (
                    {"choices": [{"index": 0, "delta": delta}]},
                    {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if calls else "stop"}]},
                    {"choices": [], "usage": step.get("usage", {"prompt_tokens": 10, "completion_tokens": 5})},
                ):
                    self.wfile.write(f"data: {json.dumps({'id': 'x', 'model': 'fake', **chunk})}\n\n".encode())
                self.wfile.write(b"data: [DONE]\n\n")

            def log_message(self, *args: Any) -> None:
                """Keep the test output clean."""

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_port}/v1"

    def __enter__(self) -> FakeLlmServer:
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_: object) -> None:
        self._server.shutdown()
        self._server.server_close()
