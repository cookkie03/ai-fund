# Struttura del progetto — alberatura approvata

Stato: alberatura approvata da Luca il 2026-10-30; creato lo scheletro dei package. Primo contratto Broker di sola lettura e adapter Alpaca paper implementati il 2026-10-31; execution e agenti ancora da sviluppare.

## Runtime unico (implementato e verificato 2026-11-20, ADR 0003)

Il sistema adotta un'architettura a **Runtime unico single-writer**:
- **Processo Runtime**: un solo processo Python (`runtime/core.py`) sempre attivo, unico writer del database SQLite sotto lock OS esclusivo (`<db>.lock` con `fcntl.flock`).
- **Event Bus & Event Log** (`runtime/events.py`): tabella append-only `events` in SQLite con hook transazionali `on_commit` in `OfficeDB.transaction()`. Rollback scarta gli eventi non committati.
- **Scheduler event-driven a zero polling** (`runtime/scheduler.py`, `runtime/jobs.py`): calcola `min(next_due_ts(), min(job.next_run()))` e dorme fino al timeout o a un evento di dominio (`task.enqueued`, `halt.changed`, `stop`). Nessun polling busy-loop.
- **Broker Stream & Fills** (`execution/alpaca_stream.py`, `execution/order_flow.py`): stream websocket Alpaca `trade_updates` in thread proprio; `apply_broker_update` gestisce fill di entrata (`trade.opened`) e di uscita TP/SL (`trade.closed`) collegati al `TradeManager`. Riconciliazione automatica all'avvio e a ogni riconnessione.
- **Trasporto HTTP & SSE** (`runtime/http.py`): FastAPI serve su `127.0.0.1:8765` endpoint per comandi (`/v1/commands/{name}` con idempotenza), letture serializzabili (`/v1/read/{name}`) ed eventi SSE (`/v1/events` con replay storico e streaming live). Autenticazione Bearer obbligatoria su bind non-loopback.
- **Client sottili** (`interface/client.py`, `interface/cli.py`): CLI, cockpit frontend e Telegram comunicano esclusivamente via HTTP/SSE con il Runtime. A Runtime spento la CLI esce pulita con codice 2. Decisione: [ADR 0003](adr/0003-single-writer-event-driven-runtime.md); spec: `.scratch/core-runtime/spec.md`.

## Container unico e accesso — 2026-12-06 (ADR 0007, fetta 1)

Il motore serve il cockpit compilato (`frontend/dist`, copiato nell'immagine da un Dockerfile multi-stage) su `/`, con fallback a `index.html` per le rotte del client; `/v1/*` e `/healthz` non vengono mai coperti. Niente più nginx né `TRADING_AGENT_API_TOKEN`. `storage/auth.py` gestisce `control.db` nella cartella dati (`/data` nell'immagine, `./data` in sviluppo): un utente con hash scrypt della password, sessioni salvate per hash, limite di 5 tentativi di login al minuto, file `reset-password` letto all'avvio, token interno 0600 per la CLI. Ogni rotta `/v1/*` tranne `/v1/auth/*` richiede la sessione o il token interno.

## Multi-conto e supervisore — 2026-12-06 (ADR 0007, fette 2-3, punto 10 emendato)

Un solo processo ospita più conti, ognuno con il proprio database, broker, endpoint LLM e credenziali vendor:
- **DB di controllo** (`<data_dir>/control.db`, lo stesso file di `storage/auth.py`): conti, segreti cifrati per conto, endpoint LLM. Le chiavi di broker, LLM e vendor sono cifrate a riposo con Fernet usando una chiave master generata al primo uso in `<data_dir>/master.key` (0600); le risposte espongono solo le ultime 4 cifre (`*_last4` / `*_set`), mai i valori.
- **Un DB per conto** (`<data_dir>/accounts/<id>/office.db`) con lo schema invariato; ogni conto ha il suo lock OS esclusivo (`fcntl.flock`) e il suo scheduler thread.
- **Supervisore** (`runtime/supervisor.py`): tiene un `Runtime` per conto, avvia i conti configurati (`start_all`), gestisce `restart(account_id)` (arresta pulitamente il vecchio: `scheduler.stop`, `runtime.stop`, join, poi ricostruisce), espone `get(account_id)` e `first_running()` (per le rotte legacy `/v1/…`). I conti con configurazione incompleta restano in `needs_setup` con l'indicazione di cosa manca (`missing`); un'eccezione all'avvio mette il conto in `error` con un `status_detail` privo di segreti.
- **Routing HTTP** (`runtime/http.py`): le rotte runtime esistenti sono buildate da un router condiviso e montate sia sotto `/v1` (primo conto in esecuzione, compatibilità CLI) sia sotto `/acct/{id}/v1` (per-conto). Una richiesta a un conto non in esecuzione restituisce 503.
- **Mapping conto → env** (`storage.control.account_env_mapping`): parte da `os.environ` meno tutte le chiavi account-scopate (`ALPACA_*`, `LLM_*`, `TRADING_AGENT_DB`, `TRADING_AGENT_ACCOUNT_LABEL`, `OPENBB_*`) così un `.env` residuo non filtra nei conti, poi sovrappone le credenziali del conto. I lettori di `os.environ` (`load_office_settings`, `handle_test_connection`, `_apply_openbb_credentials`, `openbb_credential_configured`, `account_label`) ricevono il mapping del conto.
- **OpenBB per conto** (`data.openbb_gateway.OpenBBGateway`): applica le credenziali del proprio conto immediatamente prima di ogni chiamata, sotto un lock di module, ed esegue la chiamata dentro lo stesso lock, così due conti nello stesso processo non vedono mai le chiavi dell'altro.
- **Migrazione primo avvio (punto 10 ADR 0007, emendato 2026-12-06)**: se non esistono conti e `<data_dir>/trading-agent.db` esiste, si crea il conto "Principale" adottando quel file DB e si importa UNA VOLTA broker e LLM dall'ambiente/vecchio store segreti (`storage.secrets.runtime_env()`), con l'endpoint LLM chiamato col nome dell'host. Dopo di ciò l'ambiente non viene più letto per quei valori; i conti si configurano dal browser (Settings → Accounts).

## Prototipo grafo agentico — 2026-11-05

`agents/graph.py` contiene un prototipo separato dal runtime esistente: riceve cinque callable analisti e un PM, oltre a gate di rischio e controllo di completezza iniettati. Valida ruolo, contenuto e timestamp delle analisi; il routing è provvisorio e non esegue trade. Non integra provider né broker. Separatamente, `agents/desks.py` offre quattro desk deterministici limitati; `agents/portfolio_manager.py` un Portfolio Manager con backend iniettato e astensione; `agents/risk_adapter.py` applica `execution.risk` a proposte long. `agents/desk_adapters.py` collega i quattro desk al grafo richiedendo evidence e timestamp con fuso orario, usando il più vecchio delle fonti; il gate controlla identità del symbol e direzione long. `agents/portfolio_manager_adapter.py` espone `pm_decision` e restituisce sempre `pending` al grafo. Il clock è iniettabile: senza clock si usa `now` del chiamante, utile per replay ma incapace di rilevare il tempo trascorso durante il PM. Nessun backend reale, ragionamento agentico pieno o routing definitivo. Verificati `uv run pytest -q` (200 passati, 1 saltato, 2 warning) e `uv run ruff check agents/graph.py agents/desks.py agents/desk_adapters.py agents/portfolio_manager.py agents/portfolio_manager_adapter.py agents/risk_adapter.py tests/agents` (superato). La definizione di Risk e dei confini resta aperta nella [wiki](../wiki/system/foundation/codebase-architecture.md#decisione-e-confini--2026-11-05).

Le sezioni storiche successive, inclusa l'attribuzione della topologia agentica a `workflows`, non prevalgono sulla decisione corrente: il grafo agentico sta sotto `agents`.

## Motore dell'ufficio di agenti (MVP)

Il motore sostituisce la review PM sperimentale via un provider LLM generico (rimossa, ADR 0002). Spec: `.scratch/agent-mvp/spec.md`; guida operativa: `docs/office-engine.md`.

- `workflows/office.py` (Office: scheduler, `deliver`, `run`) e `workflows/cycle.py` (CycleRunner: un Ciclo di analisi).
- `workflows/scheduling.py`: Scheduled task, fusione, limiti di data, traduttori (funzioni pure).
- `agents/backend.py`: interfaccia `AgentBackend` sostituibile; `agents/fake_backend.py` per i test; `prompts/` con i system prompt (bozze da rivedere).
- `tools/environment.py`: tool degli agenti per ruolo; nessun tool invia ordini al broker.
- `execution/order_draft.py`, `risk_gate.py`, `trailing.py`: Bozza dell'ordine, Risk Gate (solo blocca), trailing stop deterministici. `execution/order_flow.py` e `trade_manager.py`: coda di approvazione, invio seriale idempotente, Trade.
- `storage/office_db.py` (SQLite WAL, migrazioni), `storage/registry.py` (registro asincrono), `storage/retention.py` (downsampling); `data/cache.py` e `data/refresh.py` (dati DB-first).
- `interface/cli.py` (`trading-agent`) e `bootstrap.py` (cablaggio); `config/office.toml` e `config/office_settings.py`.

Il vecchio grafo agentico del prototipo (`agents/desks`, `graph`, `portfolio_manager*`, `research`, `risk*`, `workflows/langgraph_workflow`, `paper_runtime`, `trade_cycle`, `triggers`, `analysis/strategy_state`) è stato rimosso il 2026-11-18 con i relativi test. Il 2026-11-18 sono stati rimossi anche `execution/paper.py` e `execution/risk.py` (sostituiti da `order_flow`, `order_draft` e `risk_gate`). Anche il prototipo legacy (`storage/sqlite.py`, `portfolio.py`, `data/ingestion.py`, `analysis/indicator_worker.py`, `interface/dashboard.py`, `interface/server.py`, la directory `scripts/`, `compose.yaml` e `Dockerfile`) è stato rimosso.

## Obiettivo

Codice leggibile da Luca mentre cresce, con broker, fonti dati, analisi e agenti sostituibili. La wiki adiacente conserva requisiti e decisioni; questo documento presenta una possibile organizzazione del codice. L'ordine attuale richiesto da Luca è struttura → broker Alpaca paper → ulteriori moduli.

## Alternative considerate

| Struttura | Vantaggio | Costo |
|---|---|---|
| Monolite modulare per responsabilità (proposta) | Contratti e implementazioni vicini; aggiunte locali; test offline | Occorre rispettare le dipendenze tra moduli |
| Layer generici `classes/`, `providers/`, `services/` | Primo orientamento immediato per tipo tecnico | Una funzionalità si disperde tra cartelle e `Provider` diventa ambiguo |
| Framework di plugin caricati dinamicamente | Estensioni installabili separatamente | Packaging, compatibilità e discovery da gestire prima di un caso concreto |

Proposta: monolite modulare, composizione esplicita in un punto. Rivalutare plugin dinamici solo se emergerà la necessità di installare estensioni indipendenti. Modularità non equivale a creare una classe per ogni operazione.

## Alberatura di destinazione

È una mappa di crescita, non un elenco di directory da creare subito.

```text
trading-agent/
├── .agents/skills/                 # skill di Matt Pocock e altre pertinenti
├── AGENTS.md
├── README.md
├── docs/
│   ├── architecture.md            # questa proposta
│   ├── documentation.md           # come mantenere la documentazione
│   └── research/alpaca-broker.md   # ricerca tecnica con fonti ufficiali
├── pyproject.toml                 # quando inizierà lo scaffolding
├── config/                         # impostazioni validate da ambiente
├── .env.example                   # nomi dei segreti, senza valori reali
├── agents/ · analysis/ · brokers/ · data/
├── execution/ · interface/ · storage/ · tools/ · workflows/
│   ├── execution/risk_gate.py     # veto deterministico prima del broker
│   ├── brokers/                   # conto, posizioni, ordini; broker intercambiabili
│   │   ├── interface.py           # contratto Broker, indipendente da SDK
│   │   ├── models.py              # dati ed errori normalizzati del broker
│   │   └── alpaca.py              # AlpacaBroker, SDK confinato qui
│   ├── data/                      # acquisizione, freshness, rate limit, coordinamento
│   │   └── providers/             # fonti finanziarie e relativa normalizzazione
│   ├── storage/                   # DB, migrazioni, repository, dedup e retention
│   ├── analysis/                  # analisi e calcoli deterministici
│   │   ├── technical/             # esempi di future aree, create solo quando servono
│   │   ├── fundamentals/
│   │   └── backtesting/
│   ├── tools/                     # capacità esposte agli agenti
│   ├── agents/                    # singoli agenti, schemi, contesto e prompt
│   │   └── market/                # esempio di un agente con prompt locale
│   ├── workflows/                 # topologia LangGraph, trigger e scheduling
│   ├── execution/                 # guardrail, intent log, invio/recovery, costi e uscite
│   ├── interface/                 # CLI/UI su contratti applicativi
│   ├── config.py                  # lettura/validazione parametri e segreti
│   └── bootstrap.py               # sceglie e collega le implementazioni
└── tests/
    ├── brokers/                   # comportamento del contratto e mapping Alpaca
    ├── fakes/                     # fake offline utilizzabili dai test
    └── integration/               # prove Alpaca paper esplicite, separate dall'offline
```

`brokers/` co-localizza contratto e adapter invece di distribuire la stessa responsabilità tra più layer. La wiki suggerisce nomi diversi (`connectors`, `capabilities`, `orchestration`) ma li dichiara orientativi; qui corrispondono a broker/fonti, `analysis` e `workflows`. Il layout `src/` e il nome `trading_agent` sono approvati con questa alberatura.

## Regole che rendono la struttura modificabile

- I modelli Alpaca non escono da `brokers/alpaca.py`. Chiamanti e test usano dati del progetto.
- `brokers` parla con il broker; `execution` decide come eseguire un intento già validato, conserva l'intent e riconcilia gli esiti. Il broker non sceglie investimenti.
- `data` acquisisce e normalizza, con storico DB-first e live decision-critical con write-through secondo la wiki. `data/providers` confina l'SDK OpenBB: `OpenBBProvider` è l'unico adapter dati e delega a `data.openbb_gateway.OpenBBGateway`, che espone l'intero catalogo OpenBB (tutti i vendor, tutti i comandi); entrambi normalizzano OHLCV in `PriceBar`. OpenBB è il single data layer per ogni vendor che copre (yfinance compreso): non esistono adapter diretti duplicati (Yahoo rimosso). Gli agenti non chiamano vendor direttamente. `storage` persiste; non chiama vendor o LLM.
- `analysis` contiene la complessità di un'analisi; `tools` presenta agli agenti un'interfaccia piccola. Un tool complesso può usare un intero package analitico.
- `agents` definisce comportamenti riutilizzabili; `workflows` decide chi chiama chi, sequenza, parallelismo e state isolato per ticker/run.
- `bootstrap.py` è il punto di composizione: sceglie adapter e strumenti e li passa ai chiamanti. I moduli ricevono dipendenze invece di creare client esterni nascosti.
- Eventuali funzioni numeriche pure rimangono funzioni. Protocollo astratto soltanto dove serve sostituire un'implementazione reale, ad esempio Alpaca e fake offline.
- UI e dashboard usano contratti applicativi; il database è hub persistente, non un obbligo di far comunicare ogni chiamata Python attraverso SQL.

Esempi: aggiungere IBKR modifica `brokers` e la composizione, non gli agenti; aggiungere un'analisi di bilancio modifica `analysis/fundamentals`, il relativo tool e la sua registrazione; cambiare la topologia interessa `workflows`, mantenendo invariati i contratti degli agenti se i loro input/output restano uguali.

## Prima slice Broker: letture implementate

## Dashboard read-only

La dashboard locale vive in `openbb-ui/` come modulo sostituibile. Il backend
serve una UI responsive e contratti HTTP di sola lettura (`/health` e
`/api/dashboard`); non chiama vendor direttamente e non espone mutazioni.
L'avvio documentato è `./openbb-ui/openbb-ui`, con controllo health idempotente.
Database e OpenBB restano non collegati finché non viene implementato il
relativo read model.

1. Concordare i dati minimi di conto, posizione e ordine e il contratto di lettura: `get_account()`, `get_positions()`, `get_orders()`.
2. Con TDD, test offline dello stesso contratto con fake e adapter Alpaca tramite client sostituibile; normalizzare importi, valuta, identificatori, stati ed errori senza far trapelare SDK.
3. Eventuale prova esplicita su conto Alpaca paper per lettura, quando esistono credenziali. Nessun ordine necessario per questa slice.
4. Separatamente, aggiungere invio e cancellazione con gestione degli esiti incerti, ricerca tramite ID cliente e intent log persistente, prima di integrare gli agenti.
5. Integrare la policy limit + SL/TP del progetto, riconciliazione e guardrail: la presenza di un metodo SDK non autorizza un'operazione nella strategia.

Controlli mercato aperto e disponibilità dello strumento si aggiungono quando servono al primo flusso ordini. Il contratto cresce per casi verificabili, senza replicare l'intero SDK. Il backend backtest dovrà rispettare gli stessi contratti quando arriverà il suo slice.

Il paper trading Alpaca richiede `TradingClient(..., paper=True)` e chiavi paper; la documentazione distingue TradingClient dal prodotto Broker API. [TradingClient ufficiale](https://alpaca.markets/sdks/python/api_reference/trading/trading-client.html), [guida Trading](https://alpaca.markets/sdks/python/trading.html). Per vincoli e lifecycle vedere [ricerca Alpaca](research/alpaca-broker.md).

## Ambiente Notizie e Calendario (Runtime & Dashboard)

L'ambiente Notizie estende il Runtime unico per centralizzare l'ingestione e la consultazione delle notizie finanziarie e dei calendari macro ed earnings:
- **Fonti supportate**: Alpaca (con paginazione), RSS/Atom (tramite `RSSNewsProvider` con timeout e validazione URL `http(s)`), OpenBB (`company`, `world`, `economy.calendar`, `equity.calendar.earnings` con gestione graziosa di indisponibilità `unavailable`).
- **Ingestion Job**: Eseguito periodicamente dallo scheduler del Runtime (`NewsIngestionJob`), deduplica per URL o titolo/fonte, assegna i ticker in modo deterministico e registra `news.ingested` sugli eventi committati.
- **Traccia d'uso (`news_usage`)**: Registra interazioni di tipo `read` (quando un agente consulta notizie tramite tool), `cited` (citazioni nei messaggi o dossier) e `forwarded` (inoltri operativi da parte di Luca).
- **Comandi e Contratto API**: Comandi di gestione fonti (`add_news_source`, `set_news_source_enabled`, `remove_news_source`, `refresh_news`, `forward_news`) con `Idempotency-Key` e `X-Actor`, ed endpoint di lettura `/v1/read/news`, `/v1/read/news_item`, `/v1/read/news_sources`, `/v1/read/calendar`.

## Tracciabilità alla wiki

- [Confini e sequenza](../wiki/system/foundation/codebase-architecture.md), sezioni «Principio operativo», «Boundary dei package», «Slice 1».
- [Piano operativo](../wiki/artifacts/piano-operativo-trading-agent.md), principi e fasi 0–1.
- [Broker ed execution](../wiki/system/execution/execution.md), «Exchange — broker intercambiabili».
- [Dati e recovery](../wiki/system/data/data-layer.md), freshness e riconciliazione.
- [Decisioni correnti](../wiki/system/foundation/decision-log.md), precedenza delle decisioni consolidate sulle reference storiche.

I link alla wiki richiedono entrambe le repository affiancate. L'alberatura è approvata; i tre metodi Broker di lettura sono implementati e descritti in [brokers.md](brokers.md); strategia, ruolo Risk Analyst e UI non vengono risolti da questa proposta.

## Distribuzione Docker — requisito confermato

Luca richiede che il progetto sia distribuibile in produzione con Docker. Il package Python deve essere installabile nell'immagine e avviabile senza dipendenze dal percorso del Mac o dalla wiki locale.

Il rilascio dovrà includere Dockerfile e procedura di build riproducibile con dipendenze bloccate; configurazione e segreti forniti a runtime; dati persistenti esterni al filesystem effimero del container; log su stdout/stderr; processo senza privilegi e gestione SIGTERM con riconciliazione degli ordini. Paper o live dipende solo dalle credenziali dell'account configurato (un Runtime per account), non da una modalità separata. Il database può essere un servizio separato pur mantenendo l'applicazione come monolite modulare.

Stato di questo step: packaging `src/` e `.dockerignore` presenti. Dockerfile, comando applicativo, lock delle dipendenze e validazione container arriveranno con il primo flusso eseguibile. Nessuna immagine o distribuzione produzione è attestata da questo scaffolding.

## Market proxy e gate PM — 2026-11-02

Il desk market può ricevere una barra di un proxy indipendente, acquisita tramite il provider e con fonte e timestamp. Una singola quotazione non costituisce analisi macro; non viene persistita in questa slice. Il grafo mantiene il PM `pending` anche se tutti i desk hanno qualche evidenza: la presenza di dati non è una sintesi o un'autorizzazione a fare trading. Il percorso approvato resta intenzionalmente bloccato fino a una vera review PM. L'audit delle decisioni pending indica esplicitamente che manca la review PM; eventuali lacune dei desk e della review tecnica sono indicate come possibili, non accertate.

## Fundamentals correnti — 2026-11-02

`OpenBBProvider` espone la capitalizzazione corrente (metrica ``market_cap``) con simbolo, fonte e istante di osservazione al desk fundamentals, servita attraverso OpenBB (default vendor ``yfinance``, senza chiave); è un dato singolo, non un'analisi fondamentale completa né una serie point-in-time utilizzabile per backtest. Il ciclo rifiuta osservazioni successive ad `as_of`. Adapter e desk verificati offline con fixture. Freschezza specifica e persistenza non ancora verificate.

## News e desk sentiment — 2026-11-02

`AlpacaNewsProvider` normalizza titoli con fonte, URL e data; il ciclo provider può passarli al desk sentiment. Le notizie sono osservazioni, non un punteggio o una conclusione di sentiment. Copertura limitata alle prime 50 notizie della risposta: paginazione, persistenza delle fonti e sintesi LLM restano aperte. Il feed Alpaca news è stato interrogato in sola lettura; il collegamento al desk è verificato con client simulato.

## Provider e desk tecnico — 2026-11-02

`run_provider_research_cycle` acquisisce barre tramite il provider configurato, le persiste e usa la chiusura dell'ultima barra nell'intervallo richiesto come prezzo e contesto della review tecnica. Il test copre provider simulato → SQLite → desk → decisione pending → HTTP. Calcola ATR Wilder a 14 periodi dalle barre di una sola fonte, rifiutando storico insufficiente o timestamp duplicati, e sostituisce l'ATR preesistente nello state. Richiede un `as_of` esplicito e una soglia `max_age` positiva, rifiutando barre obsolete e intervalli futuri. La soglia è responsabilità del chiamante; anche la sequenza dei timestamp attesi è richiesta esplicitamente e le barre mancanti sono rifiutate. Per barre Alpaca giornaliere la sequenza può essere generata dal calendario Alpaca, usando le sessioni e la mezzanotte America/New_York come etichetta della barra; il controllo è verificato con calendario simulato. Per barre hourly il calendario genera le etichette intere sovrapposte alla sessione regolare, includendo chiusure anticipate e fuso New York; il feed può comunque comprendere dati extended-hours. La verifica delle etichette con un feed IEX reale è puntuale, non una garanzia per tutti i provider. Non sono disponibili evidenze per gli altri desk. Non è pronto per decisioni automatiche di trading.

## Evidenze desk — 2026-11-02

Il desk tecnico riporta nome, fonte, versione della formula e istante delle valutazioni quantitative effettivamente presenti; non presenta etichette generiche come evidenze. Questo migliora la tracciabilità, ma non verifica autonomamente la validità della fonte né abilita il PM.

Il grafo di ricerca lascia `pending` la decisione quando mancano evidenze dei desk o la review tecnica è incompleta; un veto risk resta `rejected`. I desk non tecnici sono ancora placeholder senza provider: questo controllo impedisce al grafo di presentarli come una sintesi approvata, `run_research_cycle` collega il grafo a `TradeCycle` solo per decisioni approvate; l'accesso diretto al ciclo resta un seam di basso livello che richiede uno state approvato dal chiamante. I desk placeholder mantengono la pipeline in attesa. Gli esiti `pending` e `rejected` vengono registrati nel repository decisioni e sono leggibili dalla dashboard; sono audit distinti dalla decisione di invio ordine.

## Composizione paper — 2026-11-02


## Rischio condiviso — 2026-11-02

`RiskAnalyst` e `TradeCycle` usano la stessa policy provvisoria di dimensionamento ATR in `execution.risk.size_trade`, evitando una review su quantità fissa diversa dall'ordine. Il ciclo rivaluta il rischio prima dell'invio; se portfolio o prezzo cambiano, la decisione può cambiare. I parametri restano da validare in backtest. Il test offline attraversa review, ciclo, SQLite e dashboard HTTP con broker simulato: non prova un ordine Alpaca né una pipeline provider completa.

## Verifica del primo modulo — 2026-10-31

Implementati `Broker` (Protocol), modelli immutabili del progetto e `AlpacaBroker` con `get_account`, `get_positions`, `get_orders`. Lo SDK è confinato in `brokers/alpaca.py`; il contratto non ha metodi di invio o cancellazione. La lettura ordini restituisce una finestra limitata, con filtri espliciti e gambe annidate; non promette uno storico completo o uno snapshot atomico tra tre richieste.

Le factory sono paper-only; il client esplicitamente iniettato resta responsabilità del chiamante. Per il timeout HTTP dello SDK 0.44 si usa la sua sessione privata solo dentro l'adapter: versione vincolata `>=0.44,<0.45`, lock 0.44.0 e regression test dedicato. Dettagli, esempi ed errori in [brokers.md](brokers.md).

Suite offline: 25 test passati; 1 prova paper opzionale saltata per impostazione predefinita. Nessuna verifica autenticata del conto di Luca né ordini inviati. Non è un runtime di trading né una validazione del deploy Docker.
