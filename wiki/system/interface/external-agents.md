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
- **CLI per tutto, MCP per poco.** La CLI in modalità `--non-interactive` stampa solo JSON, non fa domande e pretende `--account` e `--yes` per ogni modifica. Il server MCP è in sola lettura; con `--allow-changes` aggiunge solo watchlist, note, avvio di un'analisi e lettura delle notifiche.
- **Nessun tool MCP su ordini, limiti di rischio, impostazioni, prompt o credenziali.** L'analisi avviata da un agente può finire in un ordine solo passando dal Risk Gate e dalla modalità di approvazione del conto.
- **Solo stdio.** Il trasporto HTTP dell'SDK richiede un'autenticazione propria: per un'istanza remota il server gira in locale con `--runtime https://…`.

## Limiti noti

- Il server MCP in sola lettura usa `read-only-token` (#13): l'API stessa rifiuta le modifiche. Un agente che può aprire il terminale o leggere la cartella dati trova però anche `internal-token`.
- L'autore nel registro eventi è dichiarato dal client: distingue la provenienza, non prova l'identità.

## Collegamenti

- [[system/interface/frontend-module]] · [[system/foundation/codebase-architecture]]
