"""Development only: start the engine and the cockpit together, and stop both with Ctrl+C.

    uv run python scripts/dev.py               # the real engine, with your accounts in ./var
    uv run python scripts/dev.py --synthetic   # invented data, no broker and no LLM
"""

from __future__ import annotations

import argparse
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
STOP_SECONDS = 30


def port_is_free(port: int) -> bool:
    """True when no program on this computer is listening on ``port``."""
    with socket.socket() as attempt:
        # Without this option a port closed a few seconds ago would look busy.
        attempt.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            attempt.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def start(name: str, command: list[str], env: dict[str, str], folder: Path = ROOT) -> subprocess.Popen:
    """Start ``command`` and print each line of its output after ``[name]``."""
    process = subprocess.Popen(
        command,
        cwd=folder,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        # Its own group: npm starts other processes, and stop() has to reach all of them.
        start_new_session=True,
    )

    def show_output() -> None:
        for line in process.stdout:
            print(f"[{name}] {line}", end="", flush=True)

    threading.Thread(target=show_output, daemon=True).start()
    return process


def stop(process: subprocess.Popen) -> None:
    """Stop a process and everything it started; force it after ``STOP_SECONDS``."""
    for signal_to_send in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, signal_to_send)
        except ProcessLookupError:
            return  # nothing left in the group
        try:
            process.wait(timeout=STOP_SECONDS)
        except subprocess.TimeoutExpired:
            continue


def run_until_one_ends(processes: dict[str, subprocess.Popen]) -> int:
    """Wait for the first process to end by itself, which is always an error here."""
    while True:
        for name, process in processes.items():
            if process.poll() is not None:
                time.sleep(0.5)  # let its last lines, usually the reason, be printed first
                print(f"Error: the {name} stopped by itself (exit code {process.returncode}): see its lines above.")
                return 1
        time.sleep(0.2)


def main() -> int:
    """Check what is needed, start engine and cockpit, and stop both at the end."""
    parser = argparse.ArgumentParser(description="Start the engine and the cockpit for development")
    parser.add_argument("--synthetic", action="store_true", help="invented data: no broker, no LLM, no keys")
    args = parser.parse_args()

    load_dotenv(ROOT / ".env")
    engine_port = int(os.environ.get("AI_FUND_API_PORT", "8765"))
    cockpit_port = int(os.environ.get("COCKPIT_PORT", "5174"))

    if shutil.which("npm") is None:
        print("Error: npm not found. Install Node.js 22.19 or later.")
        return 1
    for name, port, variable in (
        ("engine", engine_port, "AI_FUND_API_PORT"),
        ("cockpit", cockpit_port, "COCKPIT_PORT"),
    ):
        if not port_is_free(port):
            print(f"Error: port {port}, needed by the {name}, is busy. Stop that program or set {variable}.")
            return 1
    for folder in ("frontend", "agents/pi"):  # Pi runs the agents (docs/adr/0010-pi-agent-harness.md)
        if not (ROOT / folder / "node_modules").is_dir():
            print(f"Installing the packages of {folder} (first time only)...")
            if subprocess.run(["npm", "ci", "--ignore-scripts"], cwd=ROOT / folder).returncode != 0:
                return 1

    env = {**os.environ, "PYTHONUNBUFFERED": "1"}
    engine_command = [sys.executable, "-m", "interface.cli", "run", "--port", str(engine_port)]
    if args.synthetic:
        engine_command = [sys.executable, "scripts/dev_cockpit_server.py", "--port", str(engine_port)]
    env["COCKPIT_RUNTIME_URL"] = f"http://127.0.0.1:{engine_port}"
    env["COCKPIT_PORT"] = str(cockpit_port)

    # A closed terminal or a `kill` must stop everything too, like Ctrl+C.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    signal.signal(signal.SIGHUP, signal.default_int_handler)
    processes: dict[str, subprocess.Popen] = {}
    try:
        processes["engine"] = start("engine", engine_command, env)
        processes["cockpit"] = start("cockpit", ["npm", "run", "dev"], env, ROOT / "frontend")
        data = "invented data" if args.synthetic else "your real accounts"
        print(f"Cockpit: http://127.0.0.1:{cockpit_port} ({data}). Press Ctrl+C to stop.", flush=True)
        return run_until_one_ends(processes)
    except KeyboardInterrupt:
        print("\nStopping...")
        return 0
    finally:
        # A second Ctrl+C must not interrupt the cleanup and leave a program running.
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        for process in processes.values():
            stop(process)
        print("Engine and cockpit stopped.")


if __name__ == "__main__":
    sys.exit(main())
