# Our Python code, not an OpenAlice fork

Note: "Our Python code" is replaced by [ADR 0012](0012-one-language-typescript.md).

We evaluated starting from a fork of OpenAlice (TraderAlice), which already has human order approval, push guards, multi-broker, data, UI and MCP. We stay on our own Python code with LangGraph, because what we need most is the deterministic trading process (fixed roles, Analysis Cycle, Budget, typed state, Coefficient Draft, Auto-deferral), which OpenAlice leaves to the agent's judgment. Moreover a fork would mean ~490k TypeScript lines in daily evolution, with trading still in beta. OpenAlice ideas are taken as shapes: approval queue tied to hash, Risk Gate as a list of guards, kill switch, scheduler with cursor. Workspace per ticker and MCP integration come after the MVP; the environment (tools, state, chat, orders) remains a separate layer precisely so it can be exposed later.

Decision by Luca, 2026-11-18. Wiki: `wiki/prior-art/openalice-vs-trading-agent.md`, `wiki/system/foundation/decision-log.md`.
