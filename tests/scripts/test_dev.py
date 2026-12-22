"""The development command: nothing stays running, whatever ends it."""

import os
import signal
import socket
import subprocess
import sys
import time

import pytest

from scripts import dev

# Stands in for npm: a parent that starts a child, like npm starts vite.
PARENT_WITH_CHILD = "import subprocess, sys; print('ready', flush=True); subprocess.run(['sleep', '{seconds}'])"


@pytest.fixture
def fake_programs(monkeypatch, tmp_path):
    """Replace engine and npm with small programs; returns the seconds that make each one recognizable."""
    engine, cockpit = 31000 + os.getpid() % 1000, 32000 + os.getpid() % 1000
    launcher = f"""
import sys
from scripts import dev
real_start = dev.start
fake = {{"engine": {PARENT_WITH_CHILD.format(seconds=engine)!r}, "cockpit": {PARENT_WITH_CHILD.format(seconds=cockpit)!r}}}
if "engine-fails" in sys.argv:
    fake["engine"] = "print('no database'); raise SystemExit(3)"
dev.start = lambda name, command, env, folder=dev.ROOT: real_start(name, [sys.executable, "-c", fake[name]], env)
dev.shutil.which = lambda name: name
dev.subprocess.run = lambda *a, **k: type("Done", (), {{"returncode": 0}})
sys.argv = ["dev.py"]
sys.exit(dev.main())
"""
    script = tmp_path / "launch.py"
    script.write_text(launcher)
    return script, (f"sleep {engine}", f"sleep {cockpit}")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def launch(script, *options):
    env = {**os.environ, "PYTHONPATH": str(dev.ROOT), "AI_FUND_API_PORT": str(free_port()),
           "COCKPIT_PORT": str(free_port())}
    return subprocess.Popen([sys.executable, str(script), *options], env=env, text=True, stdout=subprocess.PIPE)


def is_running(command):
    return subprocess.run(["pgrep", "-xf", command], capture_output=True).returncode == 0


@pytest.mark.parametrize("ending", [signal.SIGINT, signal.SIGTERM, signal.SIGHUP])
def test_every_way_of_stopping_leaves_nothing_running(fake_programs, ending):
    script, commands = fake_programs
    launcher = launch(script)
    deadline = time.monotonic() + 20
    while not all(is_running(c) for c in commands):
        assert time.monotonic() < deadline, "programs not started"
        time.sleep(0.05)
    launcher.send_signal(ending)
    output, _ = launcher.communicate(timeout=20)
    assert launcher.returncode == 0
    assert "[engine] ready" in output and "[cockpit] ready" in output
    assert not any(is_running(c) for c in commands)


def test_when_one_program_fails_it_says_why_and_stops_the_other(fake_programs):
    script, commands = fake_programs
    launcher = launch(script, "engine-fails")
    output, _ = launcher.communicate(timeout=20)
    assert launcher.returncode == 1
    assert "[engine] no database" in output
    assert "the engine stopped by itself (exit code 3)" in output
    assert not any(is_running(c) for c in commands)


def test_a_busy_port_is_named_before_anything_starts(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["dev.py"])
    monkeypatch.setattr(dev.shutil, "which", lambda name: name)
    monkeypatch.setattr(dev, "start", lambda *a: pytest.fail("started"))
    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        monkeypatch.setenv("AI_FUND_API_PORT", str(port))
        assert dev.main() == 1
    assert f"port {port}, needed by the engine, is busy" in capsys.readouterr().out
