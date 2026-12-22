---
title: Audit del codice — data
type: build
tags:
  - audit
  - data-vendors
created: 2026-12-22
updated: 2026-12-22
status: active
related:
  - '[[system/data/data-layer]]'
  - '[[system/data/data-vendors]]'
---

# Audit del codice — `data/`

Risposte alle domande che Luca ha lasciato nei file di `data/`. Nel codice c'è la versione breve, in inglese, sotto ogni domanda; qui quella completa. Il funzionamento d'insieme è in `docs/data-acquisition.md`, l'elenco di fonti e limiti in `docs/data-matrix.md`.

## Perché quelle classi sembravano vuote?

Dove: `data/contracts.py` (prima erano in `data/refresh.py`).

Non sono incomplete: sono **contratti**. Un `Protocol` dice solo «chi ci vende i prezzi deve avere una funzione con questo nome e questi ingressi». I tre puntini `...` in Python significano «qui non c'è niente, apposta». Il lavoro vero lo fa un'altra classe che rispetta il contratto, per esempio `OpenBBProvider` in `data/providers/openbb.py`.

Servono a due cose: il resto del progetto usa sempre gli stessi nomi, qualunque sia il vendor; nei test possiamo mettere un vendor finto con le stesse funzioni.

## Se un vendor non ha `get_fundamentals`, o la chiama in un altro modo?

`get_fundamentals` è un nome **nostro**, non dell'SDK. La tua idea (contratto unico del progetto e un adapter per ogni vendor) è quella giusta, ed è già così:

| Pezzo | Dove |
|---|---|
| Contratto | `data/contracts.py` |
| Adapter OpenBB, che traduce verso Yahoo, SEC, Nasdaq, FRED… | `data/providers/openbb.py`, `data/providers/openbb_macro.py` |
| Adapter delle news Alpaca e RSS | `data/providers/alpaca_news.py`, `data/providers/rss_news.py` |
| Scelta del vendor per ogni dato | `build_data_cache` in `data/market_data_setup.py` |
| Broker (contratto a parte) | `brokers/` |

- **Si chiama in modo diverso:** lo traduce l'adapter. `OpenBBProvider.get_fundamentals` chiama il comando OpenBB `equity.fundamental.metrics` e trasforma la risposta nel nostro formato.
- **Il vendor non ha quel dato:** `OpenBBGateway` controlla nel catalogo e dà un errore che elenca i vendor che lo hanno. L'errore si vede nello stato degli estrattori e gli altri dati continuano ad arrivare.
- **Come lo scopriamo:** non in automatico. Chi scrive l'adapter legge la documentazione del vendor.

Ho tolto cinque funzioni `adapt_…_provider` quasi identiche che provavano a indovinare se la funzione esisteva: ora si passa direttamente quella giusta.

## Cos'è una data cache e a cosa serve?

Dove: `DataCache.get` in `data/cache.py`.

È una copia locale, nel nostro DB, di dati lenti o limitati da scaricare. Chi vuole un dato chiede alla cache:

1. se la copia è abbastanza recente, risponde subito dal DB;
2. altrimenti chiama il vendor, salva la risposta e la restituisce;
3. se il vendor non risponde, restituisce l'ultima copia segnata come vecchia (`stale`).

Così dieci agenti che leggono AAPL costano una sola chiamata.

## Cosa sono gli snapshot del portafoglio?

Dove: tabella `portfolio_snapshots`, letta da `_held_in_snapshot` in `data/adaptive.py`.

| Tabella | Cosa contiene |
|---|---|
| `portfolio_snapshots` | una foto del conto intero in un istante: valore totale, liquidità, elenco delle posizioni secondo il broker |
| `trades` | una riga per operazione, con entrata, stop e target |
| `orders` | una riga per ordine inviato o in attesa |

Qui serve l'ultima foto, per sapere se un titolo è in portafoglio e quindi va aggiornato più spesso.

## Cosa registrano gli «attempts»?

Dove: `flush` e `mark_attempt` in `data/adaptive.py`.

Solo **quando** abbiamo provato a scaricare qualcosa, per esempio `insider|AAPL → 10:00`. Non i dati. L'estrazione che cercavi è altrove: `fetch` in `data/refresh.py` chiama `DataCache.get`, che chiama il vendor e salva.

Servono perché un titolo senza dati non lascia nessuna riga nel DB: senza questo appunto lo richiederemmo a ogni giro.

I 7 giorni erano un numero scritto a mano. Ora è `ATTEMPT_HORIZON`, calcolato dagli intervalli: l'intervallo più lungo (1 giorno) per il rallentamento massimo (4) fa 4 giorni. Un tentativo più vecchio non può più ritardare nulla.

## L'estrazione tiene conto dei dati già presenti?

**Prima no, ora sì.** Per i prezzi si chiedevano ogni volta gli ultimi 30 giorni.

- **Primo scarico:** due anni di barre giornaliere, 90 giorni di barre orarie.
- **Scarichi successivi:** si parte dalla quint'ultima barra salvata (`fetch_start` in `data/price_window.py`). Perché cinque e non una: l'ultima poteva essere ancora aperta, e le altre servono a capire se il vendor ha riscritto il passato.
- **Split azionario:** se una barra già chiusa cambia più dell'1%, tutta la storia è su un'altra scala, quindi si riscarica e si sostituisce.
- **News:** si riparte dall'ultimo scarico riuscito, con almeno 24 ore (un titolo appena aggiunto non ha ancora news) e al massimo 7 giorni.

**Deduplicazione:** la fa il DB. Ogni tabella ha una chiave unica (per i prezzi: titolo, orario, intervallo): se la barra c'è già viene aggiornata, non aggiunta. Per le news la chiave è l'indirizzo dell'articolo. Le operazioni degli insider invece si duplicavano a ogni scarico: corretto, con pulizia dei dati già salvati.

## Perché rallentare fuori dall'orario di mercato? E gli altri Paesi?

A mercato chiuso il prezzo non cambia, quindi per i **prezzi** il rallentamento a 4 volte resta. Per le **news** l'ho tolto: escono a ogni ora, spesso proprio dopo la chiusura.

L'orario non è più scritto nel codice come «Stati Uniti»: arriva dalle impostazioni `schedule` (apertura, chiusura, fuso). Oggi però è un solo orario per conto, perché il broker attuale tratta solo titoli USA. Con strumenti di Paesi diversi servirà un orario per ogni borsa.

## `datetime.now(UTC)` è un valore fisso?

No. UTC è l'istante attuale, uguale in tutto il mondo: Milano e New York lo scrivono diversamente, ma è lo stesso momento. Salvando tutto in UTC i dati di Paesi diversi si confrontano senza errori. Il fuso della borsa serve solo per sapere se è aperta, e arriva dalle impostazioni. Per i prezzi l'inizio e la fine ora li decide la cache guardando il DB.

## Un flusso continuo invece delle richieste periodiche?

Segue la issue #85: prima il progetto approvato da te, poi il codice.

- **News Alpaca:** il flusso esiste e consegna ogni articolo appena esce (da provare con il nostro piano). C'è un'implementazione pronta in una PR separata, che aspetta la tua decisione.
- **RSS:** resta periodico, non offre un flusso.
- **Prezzi: da decidere.** Alpaca offre il flusso, ma gratis copre solo la borsa IEX (una piccola parte degli scambi) e 30 titoli. Mescolarlo con le barre Yahoo falserebbe gli indicatori di volume.
- **Tutto il resto:** i vendor non offrono un flusso, quindi gli intervalli in `BASE_INTERVALS` restano.
