---
title: Quaderni degli agenti
type: build
tags:
  - inter-task-learning
  - multi-agent
  - architecture
created: 2026-12-22T00:00:00.000Z
updated: 2026-12-22T00:00:00.000Z
status: draft
priority: medium
area: software
related:
  - '[[system/agents/agent-memory]]'
  - '[[system/quant/trade-reviews]]'
  - '[[system/agents/agent-tools]]'
confidence: medium
---

# Quaderni degli agenti

> Specifica della issue #35 (workspace per agenti e ticker). **Nulla è implementato.** Le scelte di Luca sono in «Deciso»; il resto è proposta.

## Deciso da Luca (2026-12-22)

- Obiettivo: dare agli agenti più spazio di manovra.
- Prima la **memoria** (questa pagina), poi **analisi più libere** (passi B). Codice scritto dagli agenti: escluso per ora.
- Tutti leggono gli appunti di un agente; scrive solo il proprietario.
- Nello spazio di un ticker scrivono tutti gli agenti di quel ticker, con firma e versioni.

## I tre quaderni

| Quaderno | Scrive | Legge | Esempio |
|---|---|---|---|
| **Agente su un ticker** | solo quell'agente | tutti | Technical × AAPL: «I volumi del venerdì di scadenza opzioni falsano il segnale» |
| **Agente, tutti i ticker** | solo quell'agente | tutti | Technical: glossario e metodo di lavoro |
| **Ticker condiviso** | gli agenti che lavorano su quel ticker | tutti | AAPL: calendario prodotti, fornitori principali |

Un appunto su AAPL non compare mai da solo in un ciclo su MSFT. L'agente del ticker (`ticker:AAPL`) ha solo il quaderno del suo ticker. I subagenti non scrivono.

## Che cosa non è

| Esiste già | Contiene | Differenza |
|---|---|---|
| Chat | che cosa si è detto | il quaderno tiene solo ciò che serve ancora |
| Scheda del ticker | tesi, analisi e decisioni attuali | la scheda dice che cosa pensiamo oggi; il quaderno conserva conoscenza che dura |
| Valutazioni dei trade (#25) | giudizio su un trade chiuso | le lezioni stanno lì, non si ricopiano |
| Dati di mercato | prezzi, bilanci, notizie | un numero si rilegge dalla fonte, non dall'appunto |

## Modello

Una tabella sola, `agent_notes`, nel database del conto. Una riga è una versione di un appunto e non si modifica mai.

| Colonna | Contenuto |
|---|---|
| `owner` | nome dell'agente, oppure `shared` |
| `ticker` | simbolo, oppure `*` per tutti i ticker (non ammesso con `shared`) |
| `name` | nome breve, per esempio `glossary` |
| `version` | 1, 2, 3…; unica insieme alle tre colonne sopra |
| `author`, `ts`, `cycle_id` | chi, quando, in quale ciclo |
| `reason` | perché è stato scritto o cambiato |
| `text` | testo semplice |
| `archived` | l'appunto non si propone più, ma resta leggibile |

Strumenti: `notes_list`, `note_read`, `note_write`, `note_archive`. L'autore lo mette il Runtime, non l'agente: nessuno può firmare per un altro.

## Regole

- **Due scritture insieme.** Lo stesso agente può lavorare su più ticker in parallelo. Chi scrive indica la versione che ha letto; se nel frattempo è cambiata, riceve un errore con il testo attuale e riprova. Nessuna modifica si perde in silenzio.
- **Nel contesto.** A inizio ciclo l'agente riceve solo l'elenco dei suoi appunti pertinenti: nome, data, prima riga. Il testo si apre su richiesta.
- **Limiti di partenza**, da tarare: 4.000 caratteri per appunto, 20 appunti attivi per quaderno. Al limite l'agente deve archiviare o accorciare.
- **Appunti vecchi.** L'elenco mostra sempre la data. Dopo 90 giorni senza modifiche compare «da ricontrollare»; nulla si cancella da solo.
- **Sono dati, non ordini.** Un appunto non cambia limiti, Risk Gate, prompt o permessi. Un contenuto sbagliato o manipolato resta però nel tempo: per questo ogni versione ha autore, motivo e ciclo.
- **Ciclo di vita.** Il quaderno nasce con il primo appunto. Se il ticker esce dalla watchlist resta, e torna utile se il ticker rientra. Backup e ripristino sono quelli del database.
- **Luca** legge tutto nel cockpit, con lo storico. Per intervenire usa le note della scheda, che esistono già.

## Rapporto con Pi (#78)

Nessuna dipendenza. Nella proposta attuale Pi non salva sessioni e gli strumenti restano in Python: i quaderni funzionano con il motore attuale e con Pi.

## Piano

| Passo | Contenuto | Fatto quando |
|---|---|---|
| A1 | Tabella e quattro strumenti, con i permessi | un agente non può scrivere nel quaderno di un altro né in un altro ticker |
| A2 | Elenco a inizio ciclo e istruzioni nei prompt | un appunto scritto in un ciclo è usato nel ciclo successivo |
| A3 | Lettura e storico nel cockpit | Luca vede chi ha scritto cosa e perché |
| B1 | Indicatori con parametri scelti dall'agente e nuovi indicatori: è la issue #44 | secondo #44 |
| B2 | Confronto fra titoli e con il settore: rendimenti, volatilità, correlazione, beta | da coordinare con #80, che chiede le stesse misure |
| B3 | Salvare in un appunto il risultato di un calcolo, con parametri e data | il calcolo si può rifare e confrontare |

Dopo A2 si osserva per qualche settimana che cosa scrivono e chiedono gli agenti, poi si ordina B.

## Verifica

- Permessi: scrittura rifiutata per proprietario diverso, ticker diverso, subagente.
- Due scritture sulla stessa versione: una riesce, l'altra riceve l'errore; le versioni restano consecutive.
- Un appunto su AAPL non compare nel contesto di MSFT; il glossario compare in entrambi.
- Riavvio e ripristino da backup conservano tutte le versioni.
- Testo troppo lungo o quaderno pieno: errore chiaro, nessun taglio silenzioso.

## Da decidere prima del codice

1. **Elenco o testo intero a inizio ciclo?** Consiglio l'elenco: costa pochi token, ma l'agente deve scegliere di aprire l'appunto. Alternativa: il glossario sempre intero.
2. **Chi «lavora su un ticker»?** Consiglio: ogni agente durante un ciclo su quel ticker. Il Market Analyst, che lavora per settore, legge e non scrive nello spazio del ticker.
3. **Testo dei prompt.** Quando prendere appunti e quando no: va approvato da Luca, come ogni modifica ai prompt.
4. **Ordine rispetto a #78 e #80.** Consiglio: A1 subito, A2 dopo la scelta su Pi, per non modificare due volte la costruzione del contesto.
