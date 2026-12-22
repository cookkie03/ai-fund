"""Command line interface of the AI Fund office (thin client over the Runtime)."""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from collections.abc import Callable, Sequence
from typing import Any, TextIO

from config.office_settings import check_config
from interface.cli_commands import show
from interface.cli_parser import UsageError, build_parser
from interface.cli_run import cmd_run
from interface.client import RuntimeCallError, RuntimeClient, connect
from interface.contract import EXIT_CODES, ErrorDetail, ErrorOutput, describe

logger = logging.getLogger(__name__)


def main(
    argv: Sequence[str] | None = None,
    client_factory: Callable[[], RuntimeClient] | None = None,
    runtime_factory: Callable[[], Any] | None = None,
    out: TextIO | None = None,
) -> int:
    """CLI entrypoint. Returns the exit code: 0, or one of ``interface.contract.EXIT_CODES``."""
    out = out or sys.stdout
    raw_args = list(argv) if argv is not None else sys.argv[1:]
    parser = build_parser()
    if raw_args and raw_args[0] in ("-h", "--help"):
        parser.print_help(out)
        return 0

    # Before parsing succeeds the arguments are only text: enough to pick the error format.
    as_json = "--json" in raw_args or "--non-interactive" in raw_args
    try:
        args = parser.parse_args(raw_args)
        as_json = args.json = args.json or args.non_interactive
        return _run_command(args, client_factory, runtime_factory, out)
    except SystemExit:  # argparse has printed the help of a subcommand
        return 0
    except UsageError as exc:
        return _fail(out, as_json, "invalid_input", str(exc))
    except RuntimeCallError as exc:
        return _fail(out, as_json, exc.code, str(exc), exc.reasons)
    except Exception as exc:
        logger.debug("Command failed", exc_info=True)
        return _fail(out, as_json, "internal_error", f"Command execution error: {exc}")


def _run_command(
    args: argparse.Namespace,
    client_factory: Callable[[], RuntimeClient] | None,
    runtime_factory: Callable[[], Any] | None,
    out: TextIO,
) -> int:
    if args.command == "run":
        return cmd_run(runtime_factory, args, out)
    if args.command == "config":
        return _check_config(args, out)
    if args.command == "schema":
        out.write(json.dumps(describe(), indent=2) + "\n")
        return 0
    if args.command == "mcp":
        # Imported here: the MCP SDK is slow to load and no other command needs it.
        from interface.mcp_server import build_server

        client = connect(
            args.runtime_url, args.account, actor="mcp", timeout=args.timeout,
            read_only=not args.allow_changes,
        )
        build_server(client, allow_changes=args.allow_changes).run()
        return 0

    if args.changes_state or getattr(args, "mark_read", None) is not None:
        _require_confirmation(args)

    if client_factory is not None:
        client = client_factory()
        client.account = args.account
    else:
        # The event log tells a person at the terminal ("cli") from an agent ("cli-agent").
        actor = "cli-agent" if args.non_interactive else "cli"
        client = connect(args.runtime_url, args.account, actor=actor, timeout=args.timeout)
    args.handler(client, args, out)
    return 0


def _require_confirmation(args: argparse.Namespace) -> None:
    """Stop a change nobody confirmed: agents pass ``--yes``, a person answers the question."""
    if args.non_interactive and not args.account:
        raise RuntimeCallError(
            "account_required", "A change needs an explicit --account: list them with 'ai-fund accounts'."
        )
    if args.yes:
        return
    if not args.non_interactive:
        if args.question is None or _ask(args.question.format(**vars(args))):
            return
    raise RuntimeCallError(
        "confirmation_required", "Operation cancelled, nothing was changed: confirm it with --yes."
    )


def _ask(question: str) -> bool:
    try:
        return input(f"{question} [y/N]: ").strip().lower() in ("y", "yes")
    except (EOFError, OSError):  # no terminal to answer from
        return False


def _fail(
    out: TextIO, as_json: bool, code: str, message: str, reasons: Sequence[str] = ()
) -> int:
    """Print the error in the requested format and return its exit code."""
    error = ErrorOutput(error=ErrorDetail(code=code, message=message, reasons=list(reasons)))
    out.write((error.model_dump_json(indent=2) if as_json else message) + "\n")
    return EXIT_CODES[code]


def _check_config(args: argparse.Namespace, out: TextIO) -> int:
    """Check the local configuration: needs neither the Runtime nor the database."""
    from dotenv import dotenv_values

    from config.office_settings import load_office_settings

    problems = check_config(load_office_settings(), {**dotenv_values(".env"), **os.environ})
    if problems:
        text = "Configuration issues found:\n" + "\n".join(f"  - {p}" for p in problems)
    else:
        text = "Configuration check passed: no issues found."
    show(args, out, {"problems": problems, "ok": not problems}, text)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
