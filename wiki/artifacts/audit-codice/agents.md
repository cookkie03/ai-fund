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
> Pi è provato end to end con un server finto, ma l'Ufficio e il Bridge usano ancora il vecchio ciclo. La migrazione aspetta l'approvazione di Luca sull'ADR 0010.

## Domande

### A cosa serve `execute`?

Il modello non può eseguire niente: scrive solo "voglio usare `set_coefficients` con questi argomenti". `execute` prende quella richiesta, controlla che gli argomenti abbiano i nomi e i tipi giusti e solo allora chiama la funzione Python vera. Se il modello scrive `"due"` dove serve un numero, la funzione non parte e il modello riceve l'errore.

### A cosa servono le tre classi vuote (`BackendError` e le altre due)?

Sono tipi di errore, e il loro contenuto è il nome. Come due cartellini di colore diverso:

- `TransientBackendError`: problema passeggero, per esempio il provider è sovraccarico. Ha senso riprovare.
- `NonTransientBackendError`: problema che non passa da solo, per esempio una chiave sbagliata. Riprovare subito è inutile.

Chi riceve l'errore scrive `except TransientBackendError` e decide cosa fare. Senza classi diverse dovrebbe leggere il testo del messaggio e indovinare.

### Perché nome, ruolo, modello, endpoint, effort e chiave si ripetono così tante volte?

Perché ci sono due momenti diversi:

1. `AgentConfig` è ciò che scegli nelle impostazioni. Il modello può essere semplicemente `default`.
2. `AgentSpec` è lo stesso agente pronto a partire, con il modello vero, l'endpoint vero e il prompt caricato.

Però la costruzione di `AgentSpec` era scritta in tre posti, e lì il fastidio era giustificato: due copie avevano un errore (vedi sotto). Ora Bridge e Market Analyst usano la stessa funzione, `build_agent_spec`; quella del ciclo si unifica con la migrazione.

### Se il provider fallisce, dopo due tentativi si blocca tutto il sistema?

No. Succede questo:

1. La singola chiamata viene ritentata due volte, aspettando un po' di più ogni volta.
2. Se fallisce ancora, il ciclo di analisi riprova altre due volte.
3. Se l'agente è un analista, l'errore finisce nella chat e il ciclo continua senza di lui.
4. Se è l'agente del ticker o il Portfolio Manager, si chiude solo quel ciclo con un rinvio: arriva un avviso nella Inbox e l'analisi viene riprogrammata.

Gli altri ticker, gli ordini già inviati, gli stop e il Runtime continuano a funzionare.

### A cosa serve `RoutingBackend`?

Ogni agente può avere la propria chiave API, quindi esiste un "backend" per agente. L'Ufficio però ne conosce uno solo: `RoutingBackend` guarda il nome dell'agente e passa la richiesta a quello giusto, come un centralino. Con Pi non serve più: la chiave si legge al momento della chiamata.

### Con Pi serve ancora il backend finto dei test?

Sì. Recita la parte del modello con risposte scritte prima, così i test dell'Ufficio durano pochi secondi, funzionano senza internet e non costano nulla. Sul sistema vero non viene usato. Pi ha anche test suoi, in cui parte il processo vero e solo il provider è finto.

## Richieste di modifica

| Richiesta | Stato |
|---|---|
| Niente framework di agenti fatto in casa, usare Pi | Prova funzionante; migrazione in attesa dell'ADR 0010 |
| Eliminare `translate_effort` | Con la migrazione |
| Eliminare il fallback e aprire una issue per una versione più semplice | Con la migrazione |
| Leggere i livelli di effort dal provider e scegliere il più vicino | Con la migrazione |
| Prendere ispirazione da Tauric Research: prompt, skill, tool, DCF | Issue #79 e #80 |
| Workspace in cui gli agenti scrivono file, con regole che li guidano | Issue #35 |

## Errori trovati durante l'audit

- **Gli agenti lavoravano senza il loro prompt.** Nei cicli su un ticker la chat comincia con un messaggio di sistema che contiene data e ora. Il codice vedeva quel messaggio, pensava che il prompt ci fosse già e non lo inviava. Al Market Analyst il prompt non veniva proprio caricato. Corretto.
- **`default` non veniva tradotto.** Un agente con modello `default` chiamava il provider con un modello di nome "default" e un indirizzo vuoto, quindi falliva sempre. Il Bridge funzionava perché usava l'altra copia del codice. Corretto.
- **Il Bridge ignorava il prompt modificato dal cockpit** e leggeva sempre quello del file. Corretto.
