# ADR 0010: Pi runs the agents, one short process per agent turn

Status: **proposed**, waiting for Luca (issue #78). A working proof of concept is in `agents/pi_harness.py` and `agents/pi/`; the Office and the Bridge still use the old loop.

## Context

AI Fund asks the model, runs the requested tool, sends the result back and repeats. We wrote that loop ourselves (`agents/backend.py`, and three copies of the repetition in the cycle, the Market Analyst activation and the Bridge). Luca wants an existing, maintained harness instead.

Checked on 2026-12-21 on the npm registry and in the published packages:

| | |
|---|---|
| Owner | Earendil Works, `github.com/earendil-works/pi` (the old `@mariozechner/*` packages are deprecated and point there) |
| Licence | MIT |
| Maintenance | 72 published versions; 1.0.0 on 2026-10-01, 1.11.0 on 2026-12-21 |
| Language | TypeScript, Node 22.19 or later. It cannot be imported from Python |
| Custom endpoint | base URL, key and model id are plain parameters of the `openai-completions` API |
| Vulnerabilities | `npm audit`: none for the packages used here |

Pi comes in two layers:

- **`pi-coding-agent`**: the `pi` command, with RPC and JSON modes. It is a coding assistant: shell and file tools are built in and must be switched off with flags, it loads instructions, extensions and settings from folders, it saves sessions to disk, and custom tools need an extension.
- **`pi-agent-core`**: the loop inside it, as a library. It has no tool of its own, reads no configuration and saves nothing.

## Decision (proposed)

1. **Use `pi-agent-core` through a small runner.** `agents/pi/runner.mjs` (about 100 lines, the only Node code) builds the agent and talks to Python with one JSON object per line on stdin and stdout.
2. **One process per agent turn.** Python starts it, answers its requests and always kills it at the end.
3. **Tools stay in Python.** Pi receives name, description and argument schema. When the model asks for a tool, Pi sends a request and waits; Python validates it, runs it, logs it and answers. The Risk Gate and the order flow are never on the Pi side.
4. **No Pi sessions.** The chat in the account's database is the only memory. Each run receives the chat of one agent, on one ticker, in one cycle of one account, and nothing else. To resume after a crash, Python starts a new run with the chat plus the work already done, so no tool runs twice.
5. **The process is locked.** Node's permission model forbids starting programs and reading files outside `agents/pi`. The process receives only `PATH` and the proxy and certificate variables; the LLM key travels on stdin.
6. **Versions are exact.** Pi publishes weekly: we pin a version at least two weeks old (now 1.8.0), with its lockfile. To upgrade: change the version, run `npm install`, run `tests/agents/test_pi_harness.py`.

```text
 AI Fund (Python)                                  Pi (Node, one agent turn)
 Office / Bridge
   └─ PiHarness.run ── request: prompt, chat, tools ──▶ runner.mjs ── HTTPS ──▶ LLM endpoint
        ├─ on_reply  ◀── reply: text, tokens, cost ────  │                     (OpenAI-compatible)
        ├─ run_tool  ◀── tool_call ────────────────────  │
        │    └─ validate, run, log ── result ─────────▶  │
        ├─ keep_going ◀── turn_end ────────────────────  │
        └─ RunResult ◀── done / error ─────────────────  ┘ exits
```

`agents/harness.py` is the contract: `run`, `close`, three kinds of error. A second harness (#68) implements those two methods.

## Alternatives

- **The `pi` command in RPC mode.** Official and documented, no runner to maintain. But tools need a TypeScript extension that calls back into Python anyway, and safety would depend on switching off features meant for a coding assistant, at every upgrade.
- **One long-lived Node service.** Saves the start of the process (about 0.2 seconds per turn), but adds a service to supervise and mixes the chats and keys of several accounts in one process.
- **Keep the Python loop.** No Node to install, but it is the home-made framework Luca does not want.

## Consequences

- Node becomes a requirement of the engine: in the Docker image it is included; a manual installation needs Node 22.19+ and `npm ci --ignore-scripts` in `agents/pi`.
- The dependencies take about 110 MB, because Pi's library includes the clients of other providers. They are not loaded.
- Node's permission model does not limit the network: the process can reach other addresses, but no tool lets the model choose one.
- Replies are streamed inside Pi; Python receives each complete reply, not each word. The cockpit does not need more today.

## What comes after approval

Move cycle, Market Analyst and Bridge to `PiHarness`; delete the old loop, `translate_effort`, `StepResult` and `agents/fallback.py` (with an issue for a simpler fallback); choose the effort among the levels the provider declares; record each run as an event.
