"""The HTTP server settings that protect the login limit and let the engine stop."""

import os
import socket
import subprocess
import sys
import threading
import time

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse

from interface.cli_run import _server


def test_client_address_cannot_be_faked_and_an_open_stream_does_not_block_the_stop():
    app = FastAPI()
    stream_open = threading.Event()

    @app.get("/address")
    def address(request: Request):
        return request.client.host

    @app.get("/stream")
    async def stream():
        async def forever():
            import asyncio
            while True:
                yield "tick\n"
                await asyncio.sleep(0.1)
        return StreamingResponse(forever())

    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    server = _server(app, "127.0.0.1", port)
    engine = threading.Thread(target=server.run, daemon=True)
    engine.start()
    while not server.started:
        time.sleep(0.01)
    url = f"http://127.0.0.1:{port}"
    assert httpx.get(f"{url}/address", headers={"X-Forwarded-For": "9.9.9.9"}).json() == "127.0.0.1"

    def watch():
        with httpx.stream("GET", f"{url}/stream") as response:
            for _ in response.iter_raw():
                stream_open.set()

    threading.Thread(target=watch, daemon=True).start()
    assert stream_open.wait(5)
    server.should_exit = True
    engine.join(timeout=10)
    assert not engine.is_alive()


def test_docker_stop_reaches_the_cleanup(tmp_path):
    """Docker sends SIGTERM: the engine must close accounts and databases, not just die."""
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    engine = subprocess.Popen(
        [sys.executable, "-m", "interface.cli", "run", "--port", str(port)],
        env={**os.environ, "AI_FUND_DATA_DIR": str(tmp_path)},
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        wait_until_healthy(port, engine)
        engine.terminate()
        output, _ = engine.communicate(timeout=20)
    finally:
        engine.kill()
    assert engine.returncode == 0
    assert "Stopping" in output


def wait_until_healthy(port, engine):
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline and engine.poll() is None:
        try:
            httpx.get(f"http://127.0.0.1:{port}/healthz")
            return
        except httpx.ConnectError:
            time.sleep(0.2)
    raise AssertionError("The engine did not start")
