---
title: Audit del codice — cartella agents
type: build
tags:
  - trading-agent
  - codebase-design
created: 2026-12-22
updated: 2026-12-22
status: active
related:
  - '[[system/agents/agents]]'
  - '[[system/foundation/codebase-architecture]]'
---

# Audit del codice — cartella `agents`

Risposte ai commenti lasciati da Luca nei file di `agents/`. Lavoro collegato: issue #78, `docs/adr/0010-pi-agent-harness.md`.

> [!info] Stato al 2026-12-22
> Luca ha scelto di usare solo il motore di Pi, con un'impostazione (`agent_harness`) che renderà facile passare al Pi completo. Cicli, Market Analyst e Bridge ora girano su Pi e il vecchio codice è stato eliminato. Le domande su codice che non esiste più restano qui come spiegazione.

## Domande

### A cosa serve `execute`?

Il modello non può eseguire niente: scrive solo "voglio usare `set_coefficients` con questi argomenti". `execute` prende quella richiesta, controlla che gli argomenti abbiano i nomi e i tipi giusti e solo allora chiama la funzione Python vera. Se il modello scrive `"due"` dove serve un numero, la funzione non parte e il modello riceve l'errore.

### A cosa servivano le tre classi vuote (`BackendError` e le altre due)?

Erano tipi di errore, e il loro contenuto era il nome. Come cartellini di colore diverso: "problema passeggero, ha senso riprovare" oppure "chiave sbagliata, riprovare è inutile". Chi riceve l'errore scrive `except NomeDellaClasse` e decide cosa fare; senza classi diverse dovrebbe leggere il testo del messaggio e indovinare.

Sono state eliminate con il vecchio ciclo. In `agents/harness.py` restano tre errori con lo stesso principio: `HarnessError` (il turno è fallito), `ProviderError` (il provider ha rifiutato) e `RunCancelled` (l'abbiamo fermato noi, quindi non si riprova).

### Perché nome, ruolo, modello, endpoint, effort e chiave si ripetono così tante volte?

Perché ci sono due momenti diversi:

1. `AgentConfig` è ciò che scegli nelle impostazioni. Il modello può essere semplicemente `default`.
2. `AgentSpec` è lo stesso agente pronto a partire, con il modello vero, l'endpoint vero e il prompt caricato.

Però la costruzione di `AgentSpec` era scritta in tre posti, e lì il fastidio era giustificato: due copie avevano un errore (vedi sotto). Ora tutti usano la stessa funzione, `build_agent_spec`.

### Se il provider fallisce, dopo due tentativi si blocca tutto il sistema?

No. Succede questo:

1. Pi ritenta la singola chiamata due volte, aspettando un po' di più ogni volta.
2. Se fallisce ancora, il ciclo di analisi riprova altre due volte, ripartendo da dove l'agente era arrivato: gli strumenti già usati non vengono ripetuti.
3. Se l'agente è un analista, l'errore finisce nella chat e il ciclo continua senza di lui.
4. Se è l'agente del ticker o il Portfolio Manager, si chiude solo quel ciclo con un rinvio: arriva un avviso nella Inbox e l'analisi viene riprogrammata.

Gli altri ticker, gli ordini già inviati, gli stop e il Runtime continuano a funzionare.

### A cosa serviva `RoutingBackend`?

Ogni agente può avere la propria chiave API, quindi esisteva un "backend" per agente. L'Ufficio però ne conosceva uno solo: `RoutingBackend` guardava il nome dell'agente e passava la richiesta a quello giusto, come un centralino. È stato eliminato: ora la chiave si legge al momento della chiamata.

### Con Pi serve ancora il backend finto dei test?

Sì. Recita la parte del modello con risposte scritte prima, così i test dell'Ufficio durano pochi secondi, funzionano senza internet e non costano nulla. Sul sistema vero non viene usato. Pi ha anche test suoi, in cui parte il processo vero e solo il provider è finto.

## Richieste di modifica

| Richiesta | Stato |
|---|---|
| Niente framework di agenti fatto in casa, usare Pi | Fatto (ADR 0010) |
| Eliminare `translate_effort` | Fatto |
| Eliminare il fallback e aprire una issue per una versione più semplice | Fatto, issue #103 |
| Leggere i livelli di effort dal provider e scegliere il più vicino | Fatto quando l'agente parte; nelle impostazioni si sceglie ancora tra low, medium e high |
| Prendere ispirazione da Tauric Research: prompt, skill, tool, DCF | Issue #79 e #80 |
| Workspace in cui gli agenti scrivono file, con regole che li guidano | Issue #35 |

## Errori trovati durante l'audit

- **Gli agenti lavoravano senza il loro prompt.** Nei cicli su un ticker la chat comincia con un messaggio di sistema che contiene data e ora. Il codice vedeva quel messaggio, pensava che il prompt ci fosse già e non lo inviava. Al Market Analyst il prompt non veniva proprio caricato. Corretto.
- **`default` non veniva tradotto.** Un agente con modello `default` chiamava il provider con un modello di nome "default" e un indirizzo vuoto, quindi falliva sempre. Il Bridge funzionava perché usava l'altra copia del codice. Corretto.
- **Il Bridge ignorava il prompt modificato dal cockpit** e leggeva sempre quello del file. Corretto.
- **Il Market Analyst non vedeva i risultati dei suoi strumenti** quando lavorava da solo, e il costo delle sue chiamate non veniva registrato. Corretto.
- **`call_subagent` fingeva di delegare** (issue #100): rispondeva "compito delegato" senza che nessuno lavorasse. Lo strumento non viene più offerto e i prompt non lo nominano, finché non esisterà un sub-agente vero.
