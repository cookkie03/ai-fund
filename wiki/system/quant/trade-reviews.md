---
title: Storico e autovalutazione dei trade
type: build
tags:
  - feedback-loop
  - inter-task-learning
  - architecture
created: 2026-12-22T00:00:00.000Z
updated: 2026-12-22T00:00:00.000Z
status: draft
priority: medium
area: software
related:
  - '[[system/quant/learning-feedback-loop]]'
  - '[[system/agents/agent-memory]]'
  - '[[system/investment/rating-scoring]]'
confidence: medium
---

# Storico e autovalutazione dei trade

> Specifica della issue #25. **Stato 2026-12-23: tutti i passi implementati** (#99, `workflows/trade_review.py`, `tools/agent_tools/trade_history.py`, migrazioni 017 e 018). Cockpit: Portfolio › Performance › Closed trades. Le scelte di Luca sono in «Deciso».

## Deciso da Luca (2026-12-22)

1. Il codice calcola i **fatti**; l'agente del ticker scrive il **giudizio**.
2. Si valuta **una volta**, quando il trade si chiude.
3. Le ultime lezioni sullo stesso ticker arrivano da sole all'inizio del ciclo; il resto si cerca.
4. Luca legge e, se vuole, aggiunge la sua valutazione. Non serve mai la sua conferma: il sistema va avanti senza di lui.
5. Il giudizio è in due passaggi: prima la decisione, con ciò che si sapeva allora; poi il risultato e la lezione.

## Cosa c'è e cosa manca

| Informazione | Dove si trova oggi | Problema |
|---|---|---|
| Prezzi, quantità, stop iniziale, uscita, P&L | `trades` | nessuno |
| Ordine ed esecuzioni | `orders`, `order_events` | l'ordine non dice da quale proposta nasce |
| Tesi e analisi di allora | `dossier_versions` | nessuno: ogni versione ha data e autore |
| Contributi degli agenti | `messages`, legati al ciclo | nessuno |
| Motivo della proposta | `proposals.reason` | **la decisione del PM lo sovrascrive** (`tools/drafting.py`, `decide_proposal`); il testo originale resta solo nella chat |
| Lezioni | sezione `lessons` della scheda | non sono legate a un trade |

I testi completi delle chiamate LLM si svuotano dopo 180 giorni: la valutazione non deve dipendere da quelli.

## Modello dati (proposta)

Due colonne e una tabella nuove, in una migrazione aggiunta in coda:

- `orders.proposal_id`: la proposta da cui nasce l'ordine. Vuota per ordini manuali e vecchi.
- `proposals.decision_reason`: il motivo del PM, separato da quello dell'agente. Il messaggio di apertura del ciclo, che oggi legge `reason` come motivo del PM, va aggiornato.
- `trade_reviews`: i giudizi. Le righe si aggiungono e non si modificano mai.

| Colonna di `trade_reviews` | Contenuto |
|---|---|
| `trade_id`, `author`, `version` | unici insieme; una correzione è una nuova versione |
| `ts` | quando è stata scritta |
| `decision_quality` | `good`, `mixed`, `poor`, `not_assessable` |
| `reasoning` | perché, con riferimento alle prove |
| `lesson` | una frase, massimo 300 caratteri |
| `evidence_json` | versione della scheda, proposta e messaggi usati |

I **fatti non si copiano**: risultato, multiplo di rischio (guadagno diviso rischio iniziale), durata e motivo di uscita si calcolano da `trades` quando servono. Così un fatto non può contraddire il database.

```text
proposta ──▶ ordine ──▶ trade chiuso ──▶ fatti (codice) ──▶ giudizio (agente del ticker)
   │                                                              │
   └── tesi e messaggi di allora ─────────────────────────────────┤
                                                                  ├──▶ ciclo successivo sul ticker
                              valutazione di Luca (facoltativa) ──┘    e cockpit
```

## Come si produce una valutazione (proposta)

- La chiusura **completa** del trade mette in coda un'attività per l'agente del ticker. Le chiusure parziali no.
- È una chiamata breve con un contesto nuovo, non un ciclo di analisi. Non può creare ordini né proposte.
- Se fallisce o il budget è finito, si riprova: dopo 1 minuto, 2, 4… fino a una volta al giorno. Il trade resta «da valutare», visibile nel cockpit, e il lavoro dell'ufficio continua.
- Dopo un riavvio, i trade chiusi senza valutazione tornano in coda: il vincolo di unicità evita i doppioni.
- Se l'uscita è `reconciled_unknown` o manca il prezzo, oppure non c'è né tesi né proposta di prima dell'ingresso, il giudizio è `not_assessable`: lo scrive il codice, senza chiamare il modello. Non si stima nulla.

## Contro il «senno di poi»

1. **Prima la decisione, poi il risultato.** L'agente riceve tesi, dati e rischi di allora e giudica la decisione; solo dopo vede l'esito e scrive la lezione. Sono due passaggi della stessa attività.
2. **Solo ciò che si sapeva.** Il codice seleziona scheda, messaggi e notizie con data precedente all'ordine di ingresso. Le notizie si filtrano per data di acquisizione, non solo di pubblicazione.
3. **Decisione e risultato restano separati.** Una buona decisione può perdere e una cattiva può guadagnare; la combinazione si vede nel cockpit.
4. **Niente riscritture.** Una correzione crea una nuova versione; la precedente resta leggibile.
5. **Un caso non è una regola.** La lezione è un'indicazione per l'agente: non cambia da sola pesi, limiti o prompt, e il Risk Gate la ignora.

Limite: il modello LLM può conoscere già gli eventi passati dal suo addestramento. Le regole riducono il problema, non lo eliminano.

## Uso da parte degli agenti e del cockpit

- **All'inizio del ciclo:** le ultime 3 lezioni sullo stesso ticker, con data ed esito, aggiunte al messaggio di apertura. Se esiste una valutazione di Luca, compare accanto, con la sua firma.
- **Ricerca:** uno strumento di sola lettura, `search_trades`, con filtri per ticker, motivo di uscita, esito e periodo. Lo hanno l'agente del ticker e il Portfolio Manager. Restituisce al massimo 20 righe riassuntive; il dettaglio si chiede per un trade alla volta.
- **Cockpit:** stessi filtri nella pagina Portfolio; il dettaglio mostra tesi, decisione, ordini, uscita, giudizio e campo per aggiungere il proprio. Ogni valore mancante è scritto come mancante.
- Tutto resta dentro il conto: ogni conto ha il suo database.

## Esempi

Ultime tre lezioni dell'agente su un ticker, solo la versione più recente:

```sql
SELECT t.id, t.closed_ts, t.exit_reason, t.realized_pnl, r.decision_quality, r.lesson
FROM trade_reviews r JOIN trades t ON t.id = r.trade_id
WHERE r.author = 'ticker:AAPL'
  AND r.version = (SELECT MAX(version) FROM trade_reviews
                   WHERE trade_id = r.trade_id AND author = r.author)
ORDER BY t.closed_ts DESC LIMIT 3;
```

Buone decisioni finite in perdita:

```sql
SELECT t.ticker, t.closed_ts, t.realized_pnl, r.lesson
FROM trades t JOIN trade_reviews r ON r.trade_id = t.id
WHERE t.realized_pnl < 0 AND r.decision_quality = 'good'
  AND r.version = (SELECT MAX(version) FROM trade_reviews
                   WHERE trade_id = r.trade_id AND author = r.author);
```

Trade ancora da valutare:

```sql
SELECT t.id, t.ticker, t.closed_ts FROM trades t
WHERE t.closed_ts IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM trade_reviews r
                  WHERE r.trade_id = t.id AND r.author LIKE 'ticker:%');
```

Una valutazione (dati inventati):

> **Fatti** — AAPL, 6 giorni, uscita `sl`, −1,0 volte il rischio iniziale.
> **Decisione: `good`** — Trend e livelli erano coerenti con i dati del giorno; il rischio sugli utili del settore era scritto nella tesi.
> **Lezione** — Con un concorrente che pubblica i conti entro 3 giorni, aspettare la pubblicazione.

## Trade già esistenti

- I fatti si vedono subito.
- Il legame con la proposta si cerca così: ordine creato durante un ciclo sullo stesso ticker che ha una proposta accettata. Se la proposta è una sola, il cockpit mostra «collegamento ricostruito»; altrimenti «non disponibile». Il risultato non si scrive nel database.
- Non si generano valutazioni per il passato: sarebbero tutte scritte con il senno di poi.
- Le lezioni già presenti nella scheda restano dove sono.

## Piano

| Passo | Contenuto | Fatto quando |
|---|---|---|
| 1 | Colonne `proposal_id` e `decision_reason`; il motivo dell'agente non si perde più | un trade nuovo risale alla sua proposta e ai due motivi |
| 2 | Tabella `trade_reviews`, attività alla chiusura, giudizio in due passaggi | ogni trade chiuso ha una valutazione o risulta «da valutare», anche dopo un riavvio |
| 3 | Lezioni all'inizio del ciclo e `search_trades`; `write_lesson` si ritira | l'agente riceve le lezioni senza chiederle |
| 4 | Vista nel cockpit e valutazione di Luca | Luca aggiunge un giudizio e quello dell'agente resta intatto |

Il passo 1 conviene farlo presto: i collegamenti non registrati oggi non si recuperano con certezza domani.

## Verifica

- Chiusura parziale: nessuna valutazione. Chiusura completa: una sola, anche se l'evento del broker arriva due volte.
- Errore LLM o riavvio a metà: il trade resta da valutare e viene ripreso.
- Il primo passaggio non contiene prezzo di uscita, P&L né dati successivi all'ingresso.
- Una seconda valutazione dello stesso autore crea la versione 2; la 1 non cambia.
- Un trade vecchio mostra i campi mancanti come mancanti.

Fuori ambito: pesi automatici degli agenti, reinforcement learning, ricerca semantica → [[system/quant/learning-feedback-loop]].
