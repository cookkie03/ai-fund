---
tags:
  - interface
  - mcp
  - cli
---

# Agenti esterni: CLI e server MCP

> Percorso **agente esterno → AI Fund** (issue #63 e #64). È distinto dalla #30, che riguarda i server MCP usati dagli agenti interni. Uso, tool, codici di errore e configurazione dei client: `docs/external-agents.md`.

## Scelte

- **Un solo client HTTP** per CLI e MCP: nessuna logica di business fuori dal Runtime, stessa autenticazione, stesso registro eventi.
- **Gli agenti esterni leggono soltanto.** Vale per il server MCP e per la CLI in modalità `--non-interactive` (solo JSON, nessuna domanda). Entrambi usano `read-only-token` (#13): l'API stessa rifiuta le modifiche. Ogni futura scrittura va prima proposta a Luca.
- **Solo stdio.** Il trasporto HTTP dell'SDK richiede un'autenticazione propria: per un'istanza remota il server gira in locale con `--runtime https://…`.

## Limiti noti

- Un agente che può aprire il terminale o leggere la cartella dati trova anche `internal-token`, che ha tutti i permessi.

## Collegamenti

- [[system/interface/frontend-module]] · [[system/foundation/codebase-architecture]]
