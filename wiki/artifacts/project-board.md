---
title: Project Board — Trading Agent
type: artifact
tags:
  - trading-agent
  - roadmap
  - execution
  - architecture
created: 2026-04-30T00:00:00.000Z
updated: 2026-12-22
status: active
related:
  - "[[system/foundation/decision-log]]"
  - "[[system/foundation/implementation-status]]"
  - "[[comment-resolution-2026-07-13]]"
  - "[[syntheses/feature-gap-2026-12-11]]"
confidence: high
priority: high
area: ops
kanban-plugin: board
---

## Priorità operative correnti — 2026-11-04

> [!warning] Sequenza superata dai fatti (audit 2026-12-11)
> I cinque passi sotto sono stati in gran parte eseguiti: sei agenti configurati con prompt (ancora DRAFT), tool in `tools/environment.py`, dati via OpenBB e Alpaca, cockpit con sei pagine collegato al Runtime. Il «grafo» del punto 2 non è stato costruito: lo sostituiscono task programmati, messaggi tra agenti e sub-agent. Stato dettagliato e lacune in [[syntheses/feature-gap-2026-12-11]]; le priorità nuove sono le card 🔴 aggiunte il 2026-12-11.

> [!important] Promemoria UI da non dimenticare
> Prima di progettare o implementare la UI del Trading Agent su GitHub, **chiedere a Giuseppe (vedi lista contatti)** un confronto e un aiuto.

La board è l'unico indice canonico dei prossimi passi; le fasi precedenti nel [[artifacts/piano-operativo-trading-agent]] sono riferimento storico, non una roadmap concorrente. **Solo questa sezione è attiva**: tutte le card e i filoni nelle sezioni successive, inclusi quelli indicati come «In corso» (chat/vendor/UI e catalogo provider), sono sospesi, conservati e non cancellati, finché non rientrano nella sequenza seguente.

1. [x] 🔀 **Verificare e definire i sei agenti** *(fatto; prompt ancora DRAFT)* — Market, Sentiment, Technical, Fundamental, Risk e Portfolio Manager separati; valutare il codice residuo, ruoli, contratti e comportamenti prima di deciderne la destinazione → [[system/agents/agent-behaviors]]
2. [x] 🔀 **Definire grafo e confini dopo la verifica** *(superato: nessun grafo fisso, task + messaggi + sub-agent)* — grafo sotto `agents`; distinguere trigger, grafo e tool. Nomi e collocazione dei trigger/workflow esterni e cartelle `orchestration`/`steps` restano aperti; nessuna creazione ora. Testare il workflow con fake prima dell'infrastruttura reale → [[system/foundation/codebase-architecture#Decisione e confini — 2026-11-05]]
3. [ ] 🛠 **Definire e realizzare i tool** *(in gran parte fatto, issue #29 aperta)* — dopo il workflow → [[system/tools/tools-inventory]]
4. [x] 🛠 **Collegare adapter, provider e dati reali** *(OpenBB + Alpaca; manca il contratto `Vendor` comune, ADR 0007 slice 5)* — dopo i tool; mantenere risk e safety deterministici, senza attivare esecuzione reale → [[system/data/data-vendors]]
5. [x] 🛠 **Progettare e costruire il cockpit UI end-to-end** *(sei pagine nel codice)* — dopo i livelli precedenti; prima chiedere a **Giuseppe (vedi lista contatti)** un confronto sulla UI. Usare **[21st.dev](https://21st.dev/)** per ricerca/selezione e integrazione di componenti React/shadcn e la skill **[Impeccable](https://github.com/pbakaus/impeccable)** per shape, design direction, critique, audit e polish. Realizzare le schermate e gli stati previsti dalla spec, integrandoli con API e contratti applicativi reali e verificando responsive, accessibilità e interazioni → [[system/interface/frontend-module]] · [[system/interface/observability-dashboard]] · [[artifacts/mvp-dashboard-2026-10-31]]

## 🟠 Decisioni da prendere

- [ ] 🔀 **Spuntare il catalogo TradingAgents + OpenBot** — tutte le voci decise; redesign in una nuova chat (→ [[artifacts/handoff-redesign]], #75); domande degli agenti (#190), piano ChatGPT (#191); conferma delle proposte su dibattito (#183), meccanismo che migliora le skill (#184, dopo l'MVP), chi usa cosa (#185); thread e dossier decisi (#189). Dopo l'MVP: #62, #84, #186, #187, #188 (#79, #80, #81, #30) → [[artifacts/catalogo-tradingagents-openbot]]
- [x] 🔀 **Definire il ruolo del Risk Analyst** — deciso 2026-11-18: due livelli (Risk Analyst pari + Risk Gate deterministico) → desk pari, gate finale o modello a due livelli; aggiornare routing e prompt dopo la decisione → [[system/agents/agent-behaviors]]
- [x] 🔀 **Chiudere il confine Market / Sentiment** — confermato 2026-11-18, per tipo di informazione → Market: macro e catalizzatori; Sentiment: mood e posizionamento multi-fonte → [[system/agents/agent-behaviors]]
- [x] 🔀 **Scegliere la strategia MVP** — trend following hourly, long-only, azioni USA, USD-only, swing trading; indicatori e protocollo di backtest da chiudere → [[strategy/index]]
- [x] 🔀 **Conviction: cinque livelli** *(deciso 2026-12-21; codice da allineare con #79/#80)* — la wiki ha deciso un enum a 5 livelli (Strong Buy…Strong Sell) che scala il budget di rischio; il codice usa `conviction: float` 0–1 (`tools/schemas.py`) e il sizing non ne dipende. Scegliere e allineare codice o wiki → [[system/investment/position-sizing]] · [[syntheses/feature-gap-2026-12-11]] §8
- [x] 🔀 **Direzione visiva: `DESIGN.md`, chiaro + scuro** *(deciso 2026-12-21, `PRODUCT.md` corretto)* — `PRODUCT.md` dice tema scuro unico stile Legend; `DESIGN.md`, `docs/design-system/DECISIONS.md` e il codice seguono una banking app chiara (default) + scura. Confermare e aggiornare `PRODUCT.md` → [[syntheses/feature-gap-2026-12-11]] §8
- [ ] 🔀 **Nome e brand** — *in pausa per scelta di Luca (2026-12-22)*; criteri e rose nel decision-log (#73, #74, #75, #76)
- [x] 🔀 **Allarme per scossoni di mercato e tassi** — SPY oltre il 2%, TLT oltre l'1,5% dalla chiusura precedente; in `main` (PR #124), prova reale sulla macchina Debian da fare (#27)
- [x] 🛠 **SQLite o PostgreSQL** *(deciso 2026-12-22: SQLite)* → `docs/research/sqlite-or-postgresql.md` (#17)
- [ ] 🔀 **Rivedere prompt e investment state insieme** — convalidare ruoli, fonti, stop e campi obbligatori → [[system/agents/system-prompts]]
- [ ] 🔀 **Rivedere il catalogo esteso dell'investment state** — Luca e Salvatore potano insieme campi core, opzionali e fuori scope → [[system/investment/investment-state-template]]
- [ ] 🛠 **Formalizzare la policy `next_check_date`** — fattori, intervallo massimo, eccezioni e spiegazione richiesta al PM → [[system/orchestration/trigger-engine]]
- [ ] 🛠 **Decidere la retention di documenti e dati** — raw/object storage, metadata, derivati e criteri di conservazione → [[system/data/data-vendors]]
- [x] 🛠 **Studiare PostgreSQL, pgvector e FTS** — schema, migrazione eventuale da SQLite, ricerca ibrida e retention; nessuna migrazione prima di benchmark/review → [[artifacts/piano-operativo-trading-agent]]
- [ ] 🛠 **Progettare RAG come feature futura prioritaria** — ingestion, chunking, embeddings, retrieval ibrido, citazioni e provenance nello state → [[artifacts/piano-operativo-trading-agent]]

## 🔴 Da fare

- [ ] 🛠 **Strategia MVP in codice + backtest minimo** — tradurre il trend following hourly long-only in regole deterministiche e misurarlo con un backtest riproducibile (vectorbt o equivalente), come baseline contro cui confrontare gli agenti → [[strategy/index]] · [[system/quant/quant-backtesting]] · [[syntheses/feature-gap-2026-12-11]] §5
- [ ] 🛠 **Substrato tesi ↔ esito per il learning loop** — collegare ogni tesi/proposta all'esito del trade (`exit_reason`, P&L) per lezioni e rating degli agenti → [[system/quant/learning-feedback-loop]] · [[system/investment/rating-scoring]]
- [ ] 🛠 **Chiudere ADR 0007: slice 4 e 5** — togliere `config/office.toml` e `.env.example` come fonte dei default (ancora letti da `bootstrap.py` e `config/office_settings.py`); contratto `Vendor` comune per i provider → `docs/adr/0007-zero-config-multi-account.md`

- [ ] 🛠 **Prove sulla macchina Debian** — vendor reali, taratura dei `k`, notizie Alpaca in tempo reale (PR #93), immagine Docker con Node, un ciclo con Pi, ripristino di un backup (#18, #21, #22, #27, #78, #85)
- [x] 🛠 **Bilanci per il Fundamental analyst** *(fatto 2026-12-22, PR #135)* — lettura reale da SEC e Yahoo da provare su Debian (#98)
- [x] 🛠 **Protezione delle posizioni** — stop e target GTC, avviso se manca lo stop, Halt su tutti gli ordini, trailing stop, prezzi in centesimi (PR #147, #149, #150, #154); resta la prova sul conto, tra le prove Debian
- [ ] 🛠 **ATR a 1h nelle bozze e nuovi `k`** — eseguire `scripts/calibrate_atr.py` su Debian, poi la scelta di Luca e una sola PR (#21)
- [x] 🛠 **Cockpit: prova nel browser, mappa di un'analisi, pannelli separati** — PR #146, #152, #153 (#14, #46; di #69 resta aperta la mappa più ampia)
- [ ] ⏸ **Ufficio illustrato** — stile approvato da Luca; vista in più, che non sostituisce le altre: in pausa (#36)
- [ ] 🛠 **Container del motore senza permessi di amministratore** — prova su una copia del volume (#141)
- [x] 🛠 **Collegare ogni ordine alla sua proposta** *(fatto 2026-12-22, #99)*
- [x] 🛠 **Valutazione dei trade** — giudizio in due passaggi, lezioni a inizio ciclo, `search_trades`, valutazione di Luca e filtri nel cockpit (PR #119, #127, #155, #159) → [[system/quant/trade-reviews]] (#25)
- [ ] 🛠 **Quaderni degli agenti** → [[system/agents/agent-notebooks]] (#35)
- [x] 🛠 **Copie automatiche del database** *(fatto 2026-12-22, #109)* — su Debian resta da scegliere la cartella (`AI_FUND_BACKUP_DIR`) e provare un ripristino
- [ ] 🛠 **Avviso quando il prezzo si avvicina all'ingresso di un acquisto rimandato** — dopo la taratura dei `k` (#21)
- [ ] 🛠 **Tutto il prodotto in TypeScript, un solo programma** (#177) — ramo `refactor/177-typescript`; fatto; mancano unione della PR e prova su Debian (immagine Docker, volume reale) → [[system/foundation/decision-log]]
- [ ] 🛠 **Motore degli orari: mercati, fonti, agenti e fuso di chi legge** (#178) — dopo la conversione a TypeScript (#177); corregge anche l'analisi pre-mercato, che oggi parte alle 9 UTC
- [ ] 🛠 **Calendari di mercato e più mercati aperti insieme** (#84) — condivide il modulo degli orari con #178
- [ ] 🛠 **Prova reale del Runtime su Minisforum** — container `engine` aggiornato, Alpaca paper + LLM reale: stream connesso, riconciliazione, un ciclo completo. Ultimo gate prima di ordini reali; Luca la rimanda a dopo il cockpit (frontend prima, per avere visibilità) → [[system/foundation/architecture#Runtime unico — 2026-11-20]]
- [x] 🛠 **S9 Runtime: timeframe globale, trailing e Alert a chiusura barra** — deciso il 2026-11-20; *verificato nel codice 2026-12-11*: `PriceAlertJob` a chiusura barra su `market.bar_timeframe` con cooldown (`runtime/jobs.py`), trailing in `execution/trailing.py`. Resta aperto, prima di ordini reali: ritarare i coefficienti `k` sull'ATR orario → [[system/orchestration/trigger-engine]]
- [x] 🛠 **Cockpit: sei pagine** — *verificato nel codice 2026-12-11: pagine in `frontend/src/app/pages`, annotazioni condivise, stream tool e Bridge agent presenti* — Assistente, Ufficio, Terminale, Notizie, Portafoglio, Configurazioni; collega jolly ovunque; prima i gap di backend per pagina (ambienti in lettura/scrittura per il frontend, annotazioni condivise, stream tool, equity, vincoli e config; Bridge agent dopo), poi shell e pagine con workflow Impeccable → [[system/interface/frontend-module#Pagine del cockpit — 2026-11-20]]
- [x] 🛠 **Collegamento browser → Runtime** — *verificato nel codice 2026-12-11: proxy same-origin in `frontend/vite.config.ts`* — proxy same-origin (Vite in sviluppo) o CORS, e autenticazione dello stream SSE (`EventSource` non invia `Authorization`); da fare insieme al cockpit → [[system/interface/frontend-module]]
- [ ] 🛠 **Pulizia del repo `trading-agent`** — *(repo ora unificato in `ai-fund`: rivalutare cosa resta)* — eliminare i ~25 branch `worktree-*` obsoleti, PR/merge di `docs/agent-restart` su `main` (84 commit), `.gitignore` per `nohup.out` e `data/*.db*`, decidere se committare `.impeccable/config.json`. Subtask issue #71: 138 percorsi ignorati rimossi dal tracking, copie locali mantenute e cronologia invariata; PR #72 aperta, test offline backend e build frontend superati, merge in attesa → [[system/foundation/codebase-architecture]]
- [x] 🛠 **Completare e verificare il runtime Docker MVP** — Dockerfile, lock dipendenze, volume SQLite, healthcheck e smoke test verificati; il dev launcher resta locale e senza Docker → [[system/foundation/codebase-architecture#Alberatura approvata e requisito Docker — 2026-10-30]]

- [x] 🛠 **Analizzare Alpaca come vendor dati oltre il broker** — catalogo iniziale completato; equities, crypto, options, news, corporate actions, feed, limiti e licensing documentati. Fundamentals non confermati come prodotto API dedicato; adapter diretto avviato con OHLCV storico equities → [[system/data/data-vendors]]
- [ ] 🛠 **Costruire raccolta dati multi-vendor controllata** — capability catalog, schema normalizzato, provenance, rate limits, licensing e job opt-in per OpenBB, Alpaca e adapter diretti; niente scraping massivo implicito → [[system/data/data-vendors]]
- [ ] 🛠 **Verificare il flusso end-to-end provider → SQLite → outbox/SMA → dashboard** — *(outbox/SMA rimossi con `384362b`: da riformulare sul flusso attuale OpenBB → cache → read model)* — fixture deterministica, freshness/source visibili e caso vuoto/errore; coordinare vendor, storage e read model → [[artifacts/mvp-parallel-work-2026-10-31]]
- [ ] 🛠 **Decidere il destino del bridge Telegram locale** — validare confini di sicurezza, packaging e test; poi committare o rimuovere il lavoro non tracciato → [[system/interface/telegram-claude-bridge]]
- [x] 🛠 **Completare smoke test runtime Yahoo/Alpaca/OpenBB** — OpenBB reale e Alpaca paper in modalità di consultazione verificata con configurazione locale; evidenze separate dai test offline → [[artifacts/mvp-database-2026-10-31]]

- [ ] 🛠 **Completare Fase 0 / Fase 1 della codebase** — filone sospeso, non cancellato; configurazione e harness saranno rivalutati secondo la priorità corrente; OpenBB percorso principale per dati di mercato → [[artifacts/piano-operativo-trading-agent]]
- [ ] 🛠 **Completare le schede di copertura data vendor** — capacità, freshness, limiti, costo, licenza, fallback, chiave dedup e fake test per ogni fonte → [[system/data/data-vendors]]
- [ ] 🛠 **Allineare le pagine legacy alla policy di stato** — rimuovere gli ultimi claim non verificabili e spostare gli snapshot nel reference design → [[system/foundation/implementation-status]]
- [ ] 📈 **Consolidare metriche e metodi** — creare “Metriche (definitivo)” e collegare indicatori, metodo e backtest senza duplicazioni → [[strategy/index]]
- [ ] 📈 **Definire fonti e indicatori di sentiment** — copertura, affidabilità, limiti e interpretazione di news/social/insider → [[strategy/questions-for-salvatore]]
- [x] 🔀 **Studiare optimizer e OpenAlice come reference** — fatto 2026-11-18 → [[prior-art/libraries/openalice]], [[prior-art/libraries/cvx-portfolio-optimizer]]
- [ ] 🛠 **Studiare Qlib e QuantLab** — scheda comparativa, licenze, dipendenze, codice riusabile e compatibilità col modulo quantitative research → [[artifacts/piano-operativo-trading-agent]]
- [ ] 🛠 **Studiare e integrare vectorbt** — adapter di backtesting accessibile a umano e agenti, con risultati versionati e riproducibili → [[artifacts/piano-operativo-trading-agent]]
- [ ] 🛠 **Definire riuso da TradingAgents** — per feature coincidenti, verificare upstream/licenza/test e riusare il codice compatibile con contratti locali → [[artifacts/piano-operativo-trading-agent]]

## 🟡 In corso

- [ ] 🛠 **Pi Agent (#78)** — prova offline unita; cicli, Market Analyst e Bridge uniti con la PR #105. Resta la prova reale su Debian
- [ ] 🛠 **Refactoring e hardening del repo** — Track A e Track B (B1–B14 e trailing stop) completate su `refactor/61-repo-cleanup`; PR aperta verso `main`, in attesa di review e merge di Luca. Issue #61. → [[system/foundation/decision-log]]

- [ ] 🛠 **Demo pubblica del cockpit su GitHub Pages** — build demo con toy data, `HashRouter`, base `/ai-fund/` e `DemoRuntimeClient` isolato dal Runtime; workflow di deploy da `main` e build demo in CI. In attesa di merge e prima pubblicazione; l'abilitazione di Pages con source «GitHub Actions» è manuale. → [[system/interface/frontend-module#Demo statica pubblica — 2026-12-06]] · [[system/foundation/decision-log]]

- [x] 🛠 **Attivare il flusso GitHub per il codice** — CI e release manuale su `main` (2026-11-23); branch per pagina del cockpit. → [[system/foundation/git-workflow]]

- [x] 🛠 **Runtime unico: secondo giro di correzioni** — N1–N4 verificati offline; N6 unifica il percorso del DB nel wiring di produzione. N5 rinviato; rimane il backoff da 1 s. Evidenze e limiti → [[system/foundation/implementation-status]].
- [ ] 🛠 **MVP in quattro chat: vendor/schema, database, OpenBB e dashboard** — guida operativa, SQLite MVP e frontend React/TypeScript operativo; nuove implementazioni da verificare → [[artifacts/mvp-parallel-work-2026-10-31]]
- [ ] 🗄️ **Implementare la materializzazione incrementale dei derivati — SMA v1** — *fatta in `6ae11e0`, poi **rimossa** con il prototipo in `384362b`; oggi non esiste materializzazione dei derivati* — migration `indicator_values`/outbox, ingestion atomica, worker idempotente, watermark, status, retry e rebuild verificati; estendere agli altri indicatori solo dopo chiusura delle formule/parametri MVP → [[system/data/db-access-performance]]
- [x] 🛠 **Formalizzare le formule tecniche pure iniziali** — EMA, RSI Wilder, MACD, ATR Wilder e Pivot Points classici disponibili e testati in `analysis.indicators`; la materializzazione resta SMA-only finché la strategia MVP non chiude i parametri → [[system/quant/quant-backtesting]]

- [ ] 🛠 **Catalogo tool/vendor per capacità, OpenBB-first** — mantenere l'inventario per capacità e completare la vista navigabile multi-provider; fallback da definire → [[artifacts/tool-catalog.base]]
- [ ] 🛠 **Rendere leggibili le reference storiche** — distinguere pattern utili da snapshot non correnti, senza eliminare informazione → [[system/_reference/canvas-code-mapping]]

## 💡 Idee / Post-MVP

- [ ] 💡 **Prompt degli agenti visibili e modificabili dalla UI** — Luca vuole poter rivedere e modificare dal cockpit i prompt di ogni agente (oggi in `prompts/*.md`). Emerso nell'intervista del refactoring 2026-12-11; feature separata.
- [ ] 💡 **Sezione Evaluation del cockpit** — da progettare anche a livello di idea: performance del portafoglio e degli agenti, costo per token, evaluation degli agenti specialisti → [[system/interface/frontend-module#Pagine del cockpit — 2026-11-20]]
- [ ] 💡 **Repository unica «AI Fund», GitHub-friendly** — fondere `trading-agent` e `trading-agent-wiki` in un solo repo (cartelle `raw/`, `wiki/` e quelle del codice), sul modello di repo di servizi noti (es. OmniRoute): README, struttura, contributi, release. Posizionamento: piattaforma a 360° per gestire un portafoglio in autonomia, aumentata dall'apporto umano.
- [ ] 💡 **Toolset del Technical sul grafico TradingView** — il grafico TradingView integrato è l'ambiente condiviso da Luca (cockpit) e dal Technical Analyst; nelle prossime versioni un toolset estremamente efficiente in token che dà all'agente pieno controllo del grafico (indicatori, timeframe, titoli, disegni), con la cura di ottimizzazione di [antirez/ds4](https://github.com/antirez/ds4). Non un progetto MCP a sé → [[system/agents/agent-tools#Grafico TradingView come ambiente principale (visione, 2026-11-20)]]
- [x] 💡 **Bridge agent nel Runtime** — *verificato nel codice 2026-12-11*: `runtime/bridge_runner.py`, `tools/bridge_tools.py`, comandi `bridge_*` in `runtime/http.py`, pagina Assistente.

- [ ] 🛠 **Configuration & State Agent conversazionale** — evoluzione Post-MVP del cockpit: permettere modifiche in linguaggio naturale a configurazioni personali, state, strategie e provider autorizzati tramite preview/diff, validazione, conferma, API tipizzate, audit e rollback ove supportato. Nessuna modifica a codice sorgente, prompt protetti o segreti → [[system/interface/frontend-module]] · [[system/interface/observability-dashboard]]

- [ ] 🛠 **Ricercare la portabilità tra backend agentici** — valutare successivamente LangGraph, Hermes, Pi e Claude Code; nessuna compatibilità è acquisita → [[system/foundation/codebase-architecture#Decisione e confini — 2026-11-05]]

- [ ] 🔀 **Sintesi strutturata dello storico news** — tool parametrico per date/parole chiave e recap di competizione/mercato → [[system/data/data-vendors]]
- [ ] 🛠 **Memoria semantica RAG + grafi** — valutare librerie solo dopo stabilizzazione di dati, dedup e contratti → [[system/agents/agent-memory]]
- [ ] 🛠 **Benchmark dinamico e rating-drift trigger** — introdurre dopo MVP, senza guidare oggi le decisioni del PM → [[system/orchestration/universe-watchlist]]
- [ ] 🛠 **Backtest utente persistente nella UI** — evoluzione futura su contratti stabili; frontend React/TypeScript MVP già nel piano parallelo → [[system/interface/frontend-module]]
- [ ] 🔀 **Scouting periodico di prior-art** — OpenBB, FinRL, Kronos, SFC e altri riferimenti diventano decisioni solo dopo una scheda di studio → [[system/data/data-sources-tool-map]]
- [ ] 💡 **Alphaspread dentro (DCF + target price)** — scouting di progetti GitHub/librerie di partenza per il calcolo automatico del valore intrinseco (DCF, buildato custom) e target price, tipo Alphaspread → [[system/foundation/decision-log]] (2026-12-06) · [[system/investment/cost-accounting]]
- [ ] 💡 **Mappa geografica investimenti** — dove geograficamente si è investiti, con metriche per area → [[system/interface/observability-dashboard]] § Evoluzione
- [ ] 💡 **Grafico a torta asset allocation** — equity / bond / commodities / cash → [[system/interface/observability-dashboard]] § Evoluzione
- [ ] 💡 **Grafico per settori con metriche** — ognuno con le proprie metriche → [[system/interface/observability-dashboard]] § Evoluzione
- [ ] 💡 **Emulatore commissioni a runtime** (issue #187, dopo l'MVP) — *nessun codice: il vecchio `CommissionModel` è stato rimosso* — commissioni *expected* dal broker incluse nei calcoli rischio/rendimento → [[system/foundation/decision-log]] (2026-12-06) · [[system/investment/cost-accounting]]
- [ ] 💡 **Registro transazioni** → [[system/investment/cost-accounting]] · [[system/execution/execution]]

## ✅ Fatto

- [x] 🛠 **Runtime unico (S1–S8 + review R1–R12, N1–N6)** — chiuso offline il 2026-11-20: 350 test verdi, smoke con Office di test, review terminata (`.scratch/core-runtime/review.md`) → [[system/foundation/architecture#Runtime unico — 2026-11-20]]
- [x] 🛠 **Motore MVP dell'ufficio di agenti completato e verificato** — chiusi e verificati i 9 gap residui della spec (US 12, 16, 62, 77, 85, 89, 101, 102, 117), 255 test offline passati, ruff pulito, motore distribuito su container Docker in produzione (`engine`), ciclo reale con LLM completato (esito accepted), stato ordini allineato al broker Alpaca paper → [[_meta/log]]
- [x] 🛠 **Adottate le convenzioni pragmatiche per i commenti Python** — metodo why-first ispirato ad antirez; docstring per interfacce, invarianti e vincoli; commenti algoritmici per le future ratio economiche e commenti storici solo per vincoli esterni verificabili → [[system/foundation/python-commenting-conventions]]
- [x] 🛠 **Primo Broker read-only con Alpaca e test offline** — conto, posizioni e finestra ordini; prova paper opt-in predisposta ma non eseguita sul conto di Luca → [[system/foundation/implementation-status#Broker read-only — verifica 2026-10-31]]

- [x] 🛠 **Approvata e avviata la struttura modulare** — package iniziali e packaging presenti; requisito Docker produzione registrato → [[system/foundation/codebase-architecture#Alberatura approvata e requisito Docker — 2026-10-30]]

- [x] 🛠 **Ripartenza da zero con skill di Matt Pocock conservate** — rimosso codice precedente nel commit locale `88ca413`; cronologia preservata, nessun push → [[system/foundation/implementation-status#Ripartenza confermata — 2026-10-30]]

- [x] 🛠 **Collegate le due cartelle locali ai repository GitHub** — clone completo di codice e wiki, tracking `origin/main` e regola di consultare la wiki prima di ogni attività negli `AGENTS.md` locali → [[system/foundation/implementation-status#Verifica workspace — 2026-10-30]]
- [x] 🛠 **Assorbiti i commenti Obsidian e le daily note rilevanti** — ogni annotazione ha una destinazione; le pagine operative non contengono più commenti nascosti → [[comment-resolution-2026-07-13]]
- [x] 🛠 **Riorganizzato `wiki/system/` per dominio** — spostati i file, aggiornati i wikilink e separato il reference design → [[system/foundation/wiki-reorganization]]
- [x] 🛠 **Stabilita la policy di stato del vault** — la wiki descrive requisiti; il repository esterno non viene attestato senza verifica → [[system/foundation/implementation-status]]
- [x] 🛠 **Scelta framework consolidata** — LangGraph + LangSmith *(2026-12-11: `langgraph` è dichiarato in `pyproject.toml` ma nessun modulo lo importa; il Runtime usa `agents/backend.py`)*; Datapizza AI resta prior-art storico → [[system/foundation/stack]]
- [x] 🛠 **State schema aggiornato** — struttura annidata a campi fissi, senza Opzione C/sealing → [[system/investment/state-schemas]]

%% kanban:settings
```
{"kanban-plugin":"board","list-collapse":[null,null,null,null,null]}
```
%%
