# ADR 0012: the whole product is TypeScript, market data comes from direct adapters

Status: decided by Luca on 2026-12-30 (issue #177). In progress on the branch `refactor/177-typescript`.

## Context

The cockpit is TypeScript, the engine was Python, and Pi, which runs the agents, is a Node library that Python had to start as a
separate process. Two languages meant two toolchains, a protocol between them, and threads and locks to coordinate it all.
The only library without a TypeScript version was OpenBB: we used about 15 of its commands, with free vendors.

## Decision

1. **`server/` replaces the Python packages.** Node runs the `.ts` files directly: no build step for the engine. SQLite,
   encryption, tests and WebSocket are the ones built into Node.
2. **One thread.** Database calls are synchronous, network calls are asynchronous, and a transaction never waits for the network.
   A `Mutex` replaces a lock only where several network calls must stay together (order flow, commands).
3. **Pi runs inside the process.** It has no tools except the ones we pass to it. This gives up the sandboxed process of
   [ADR 0010](0010-pi-agent-harness.md); the contract `AgentHarness` stays, so another harness can still be added.
4. **Market data: a table says which vendors serve each kind of data, in order**, as TauricResearch/TradingAgents does. Each vendor
   has one adapter that returns our own contract. This keeps [ADR 0011](0011-one-contract-per-data-feature.md) and drops its rule
   "OpenBB stays the way to every vendor it covers". The next vendor is asked only when the previous one is unavailable.
5. **Data folders stay valid.** Same tables, same migrations, same encryption: an existing installation opens as it is.
6. **Removed**: Telegram bot, MCP server, OpenBB, benchmark script, log review, the `TRADING_AGENT_*` names.

This also replaces "our Python code" in [ADR 0002](0002-own-code-not-openalice-fork.md): the code is still our own, not a fork.

7. **The repository only initialises and starts the server.** Everything a user may change is in the cockpit and saved in the
   database: keys, models, system prompts, vendors, limits, alerts, and the runtime of each agent. `config/office.toml` goes away.
   Pi is the runtime we keep; the setting makes room for others, such as OpenCode, without promising them.

8. **One program.** One process holds accounts, agents, jobs, HTTP and serves the pages. The pages use the types of the program's own
   functions, with no copies. The only passage left is browser to program, because keys, database and agents must not reach the
   browser.
9. **Every function has a one-line comment**, checked by a test (`server/test/code-standards.test.ts`).
10. **Sells of the Portfolio Manager, partial ones included, never ask the user**, unless the approval setting says so.

## Consequences

- The paid vendors OpenBB offered (FMP, Intrinio, Polygon, Tiingo, Benzinga, Trading Economics) are not available until someone
  writes their adapter.
- When Yahoo, the SEC or Nasdaq change their answers, we fix the adapter ourselves.
- Pi's code shares the process with the broker keys: a new Pi version must be read before it is installed.
