"""The 'run' CLI command: starts the runtime loop for one account under the single-writer lock."""

from __future__ import annotations

import argparse
import logging
import signal
from collections.abc import Callable
from typing import Any, TextIO

from config import env as env_names
from config.defaults import DEFAULT_API_HOST, DEFAULT_API_PORT
from config.env import env_value
from storage.auth import read_internal_token

logger = logging.getLogger(__name__)


def _server(app: Any, host: str, port: int) -> Any:
    """The HTTP server of the engine."""
    import uvicorn

    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level="warning",
        # X-Forwarded-For can be written by the client: trusting it would give every login guess
        # a new address, and so no limit.
        proxy_headers=False,
        # An open cockpit keeps its event stream forever: without a limit the engine never stops
        # by itself, and Docker kills it before accounts and databases are closed.
        timeout_graceful_shutdown=3,
    )
    return uvicorn.Server(config)


def cmd_run(runtime_factory: Callable[[], Any] | None, args: argparse.Namespace, out: TextIO) -> int:
    import fcntl
    import threading
    from pathlib import Path

    from config.paths import resolve_db_path
    from runtime.http import create_app

    host = getattr(args, "host", None) or env_value(env_names.API_HOST, default=DEFAULT_API_HOST)
    port_text = str(getattr(args, "port", None) or env_value(env_names.API_PORT, default=str(DEFAULT_API_PORT)))
    if not port_text.isdecimal() or not 1 <= int(port_text) <= 65535:
        out.write(f"Error: the API port must be a number between 1 and 65535, not {port_text!r}\n")
        return 1
    port = int(port_text)
    token = getattr(args, "token", None) or env_value(env_names.API_TOKEN) or read_internal_token()

    # Backwards-compatible single-runtime path (used by the CLI test hook).
    if runtime_factory is not None:
        from runtime.core import Runtime

        # Early process lock check before building office or touching DB
        resolved_db_path = resolve_db_path()
        lock_file = None
        if resolved_db_path != Path(":memory:"):
            lock_path = resolved_db_path.with_suffix(".db.lock")
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            lock_file = open(lock_path, "w")
            try:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                lock_file.close()
                out.write(
                    f"Error: another Runtime process is already active on the database: {resolved_db_path}\n"
                )
                return 1

        rt: Runtime = runtime_factory()
        out.write(
            f"Starting AI Fund Runtime on {host}:{port}... Press Ctrl+C to stop.\n"
        )
        out.flush()
        app = create_app(rt, token=token, host=host)

        server = _server(app, host, port)

        def _stop_all() -> None:
            server.should_exit = True
            rt.scheduler.stop()
            rt.stop()

        if hasattr(rt.office, "_stop_event"):
            def _watch_stop() -> None:
                rt.office._stop_event.wait()
                server.should_exit = True

            watch_thread = threading.Thread(target=_watch_stop, daemon=True)
            watch_thread.start()

        rt.start()
        scheduler_thread = threading.Thread(target=rt.scheduler.run, daemon=True)
        scheduler_thread.start()

        try:
            server.run()
        except KeyboardInterrupt:
            out.write("\nStopping Agent Office...\n")
        finally:
            _stop_all()
            scheduler_thread.join(timeout=1.0)
            if lock_file is not None:
                try:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
                    lock_file.close()
                except (OSError, ValueError) as err:
                    logger.debug("Releasing the run lock failed: %s", err)
        return 0

    # Multi-account path: build the supervisor and start every configured account.
    from config.paths import backup_dir, data_dir
    from runtime.backup_loop import BackupLoop
    from runtime.supervisor import Supervisor
    from storage.control import ControlStore

    dd = Path(data_dir())

    # Process lock on the control database so a single instance runs per data dir.
    lock_path = dd / "control.db.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_file = open(lock_path, "w")
    try:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        lock_file.close()
        out.write(f"Error: another process is already active on the data directory: {dd}\n")
        return 1

    out.write(
        f"Starting AI Fund Runtime on {host}:{port}... Press Ctrl+C to stop.\n"
    )
    out.flush()

    try:
        store = ControlStore(dd)
        supervisor = Supervisor(store)
        supervisor.start_all()  # migration + start of configured accounts
        backups = BackupLoop(dd, backup_dir(dd), supervisor)
        backups.start()
    except Exception:
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            lock_file.close()
        except (OSError, ValueError) as err:
            logger.debug("Releasing the run lock failed: %s", err)
        raise

    app = create_app(supervisor=supervisor, token=token, host=host, data_dir=dd)

    server = _server(app, host, port)
    # `docker stop` sends SIGTERM: treat it like Ctrl+C, so that the cleanup below runs.
    signal.signal(signal.SIGTERM, signal.default_int_handler)

    def _stop_all() -> None:
        server.should_exit = True
        backups.stop()
        supervisor.stop_all()

    try:
        server.run()
    except KeyboardInterrupt:
        out.write("\nStopping Agent Office...\n")
    finally:
        _stop_all()
        try:
            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            lock_file.close()
        except (OSError, ValueError) as err:
            logger.debug("Releasing the run lock failed: %s", err)

    return 0
