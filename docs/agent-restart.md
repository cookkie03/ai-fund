# Restart: agent definition

Status: agreed starting point as of 2026-11-05; does not describe an already completed implementation. The shared source of decisions and next steps is the adjacent wiki, in particular `wiki/artifacts/project-board.md` and `wiki/artifacts/architettura.canvas`.

## Direction

- Six distinct agents: Market Analyst, Sentiment Analyst, Technical Analyst, Fundamental Analyst, Risk Analyst and Portfolio Manager. The groupings in the canvas are visual.
- The agent graph, the triggers that start the cycles and the tools have distinct responsibilities. The location of the trigger and outer cycle code remains to be defined; do not introduce `steps/` or `orchestration/` folders just to anticipate it.
- Agents are first verified and developed; then tools, provider and data integrations, then frontend. Previous tracks are suspended, not cancelled. Tests and simulated dependencies accompany development.
- Research how to make the execution backend of individual agents replaceable; compatibility with specific platforms is not yet demonstrated.
- The experimental PM reviewer is shelved as a concept, not the Portfolio Manager. Preexisting code is to be evaluated, not automatically removed.
- Risk and order protections remain deterministic; no authorization for execution with a real broker.
