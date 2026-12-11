---
title: Feature pianificate vs implementate — audit 2026-12-11
type: synthesis
tags:
  - trading-agent
  - roadmap
  - implementation-status
created: 2026-12-11
updated: 2026-12-11
status: active
related:
  - "[[artifacts/project-board]]"
  - "[[system/foundation/implementation-status]]"
  - "[[system/foundation/decision-log]]"
  - "[[artifacts/piano-operativo-trading-agent]]"
confidence: medium
priority: high
area: software
---

# Feature pianificate vs implementate — audit 2026-12-11

> Confronto fra le feature pensate (wiki, `docs/`, ADR, `PRODUCT.md`, conversazioni passate in Knowledge OS) e il codice di `main` al commit `35c85d6`. Per ogni feature: **come doveva funzionare** e **cosa c'è davvero**. Fotografia, non spec: le decisioni restano nel [[system/foundation/decision-log]].

## Metodo

- **Fonti del "pensato"**: board, piano operativo, hot-cache, decision-log, pagine `wiki/system/**`, `wiki/strategy/**`, ADR 0001–0007, `PRODUCT.md`, `docs/frontend.md`, `docs/design-system/DECISIONS.md`. Da Knowledge OS: chat Luca ↔ Salvatore del 2026-12-06, sessioni cockpit del 20–24/11, sessione di produzione del 07–09/12 (zero-config, watchlist, credenziali, alert), memorie dell'agente.
- **Fonti del "fatto"**: grafo graphify aggiornato su `35c85d6` per localizzare il codice, poi lettura mirata dei file. Estrazioni per dominio delegate a OpenCode (`kilo-auto/free`); ogni affermazione è stata ricontrollata sul codice. Due estrazioni citavano moduli eliminati (`tradingagents/`, `brain/`, `agents/graph.py`) prendendoli dalla wiki: scartate dove contraddette.
- **Legenda stato codice**: ✅ implementato come pensato · 🟡 parziale · 🔀 divergente (fatto in altro modo) · ❌ assente · 💡 idea, assenza attesa.
- Non sono stati eseguiti test né il Runtime: "implementato" significa codice presente e coerente, non comportamento verificato in produzione.

## Sintesi

| Area | ✅ | 🟡/🔀 | ❌ (deciso) | 💡 |
|---|---|---|---|---|
| Agenti e ufficio | 9 | 3 | 3 | 2 |
| Trigger, cicli, scheduling | 7 | 2 | 1 | 1 |
| Ordini, rischio, costi | 7 | 2 | 2 | 1 |
| Dati | 5 | 5 | 2 | 1 |
| Quant, strategia, backtest | 2 | 1 | 4 | 2 |
| Cockpit | 9 | 5 | 2 | 4 |
| Piattaforma (zero-config, deploy) | 9 | 3 | 0 | 1 |

**In una frase**: il motore operativo (Runtime, ufficio di agenti, ordini bracket ATR, Risk Gate parametrico, alert a chiusura barra, multi-account, cockpit a sei pagine con Bridge) è più avanti di quanto dicano board e issue; il *cervello quantitativo* (backtest, strategia MVP codificata, learning loop, costi) e la *pulizia zero-config* sono indietro rispetto a quanto deciso.

## 1. Agenti e ufficio

| Feature | Come la volevi (fonte) | Nel codice | Stato |
|---|---|---|---|
| Sei agenti separati + PM | Market, Sentiment, Technical, Fundamental, Risk, PM; Analyst = LLM + tool deterministici (decision-log 2026-11-05/18) | `config/office.toml` `[agents.*]`, `prompts/*.md`, `workflows/office.py` | ✅ |
| Agenti pari che si scrivono | Ufficio a messaggi, PM orchestratore, chat per agente e argomento (2026-11-18) | tool `send_message`, `call_subagent` in `tools/environment.py` | ✅ |
| Compattazione chat a ogni ciclo | Memoria = chat compattata a fine ciclo (2026-11-18) | `workflows/office.py:226` `_compact_pm_chat` | ✅ |
| Ticker agent + dossier versionato | ADR 0004: `ticker:<SYM>` coordina gli specialisti, aggiorna il dossier, propone al PM | `prompts/ticker_agent.md`, tool `write_thesis`/`submit_proposal`, `dossier_versions` | ✅ |
| Bridge agent | ADR 0005; board e `PRODUCT.md` lo danno "dopo il cockpit" | `runtime/bridge_runner.py`, `tools/bridge_tools.py`, comandi `bridge_*` in `runtime/http.py` | ✅ (doc in ritardo) |
| Risk a due livelli | Risk Analyst LLM (antitesi) + Risk Gate deterministico (ADR 0001) | `prompts/risk_analyst.md` + `execution/risk_gate.py` | ✅ |
| Watchlist come toolset | Lista di partenza alla prima installazione; tutti gli agenti aggiungono/tolgono, nessun limite, nessun job di revisione, motivo breve (Luca 2026-12-07) | `runtime/core.py:310` seed 10 large cap; tool `watchlist_get/add/remove/set` con `added_by` e nota | ✅ |
| Market Analyst fuori dai cicli | Chat a tema, calendario, macro, viste di settore (Q32) | tool `macro`, `news_by_theme`, `econ_calendar`, `sector_perf`, `set_sector_view`; `MarketAnalystFixedJob` | ✅ |
| Lezioni dopo la decisione | Una riga di lezione sulla decisione precedente | tool `write_lesson`, `workflows/office.py:311` | ✅ |
| Prompt definitivi | Scheletro a 7 blocchi, rivisti con Luca (board: "Rivedere prompt e investment state insieme") | `prompts/*.md` ancora marcati *DRAFT for Luca's review* | 🟡 |
| Conviction | Enum a 5 livelli Strong Buy…Strong Sell che scala il sizing (rating-scoring §1) | `tools/schemas.py:23` `conviction: float 0–1`; nessun effetto sul sizing | 🔀 |
| Investment state | Schema annidato a campi fissi con gate di completezza e validazione collettiva ([[system/investment/state-schemas]]) | dossier/tesi testuali per ticker + `next_check_date`; nessuno schema a sezioni A–D | 🟡 |
| Substrato tesi ↔ esito | Log da subito per confrontare la tesi di ogni agente con l'esito ([[system/quant/learning-feedback-loop]]) | solo `exit_reason` sui trade (`storage/office_db.py:141`); nessun collegamento tesi-esito | ❌ |
| Scoring degli agenti / Valutatore | Meta-valutazione agenti, Valutatore post-MVP | nulla | ❌ (post-MVP) |
| Sentiment social | Reddit/StockTwits/X (social post-MVP) | solo news, ratings, insider | ❌ (post-MVP) |
| Workspace persistenti per agenti e ticker | Issue #35, idea OpenAlice | nulla | 💡 |
| Ricerca web / MCP come tool | Issue #19, #30 | nulla | 💡 |

## 2. Trigger, cicli e scheduling

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| Scheduled task unico richiamo | `schedule_task(when, chat, note)` sostituisce il polling; `next_check_date` delle tesi crea task (2026-11-18, 2026-12-07) | tool `schedule_task`; `workflows/scheduling.py:261`; `workflows/cycle.py:375` usa `next_check_date` | ✅ |
| Scheduler event-driven | Zero polling, sveglia su eventi di dominio (S3) | `runtime/scheduler.py`, `runtime/jobs.py` | ✅ |
| Cicli paralleli con pool persistente | `max_parallel` worker, slot liberato → task successivo (2026-12-08) | `config/office_settings.py:206` `max_parallel=3`; `cycle.closed` sveglia lo scheduler | ✅ |
| Recovery cicli interrotti | Cicli `open` all'avvio → `interrupted` + task di recovery | `workflows/office.py:839` | ✅ |
| Alert prezzo a chiusura barra (S9) | Timeframe globale 1h, quattro condizioni, alert unico composto, cooldown 3 h (2026-11-20) | `runtime/jobs.py:729` `PriceAlertJob` su `market.bar_timeframe`, cooldown configurabile | ✅ (board e issue #21 ancora aperti) |
| Alert trimestrali e calendario macro | Trimestrali solo per posizioni, configurabili da Settings (2026-11-20, 2026-12-07) | `EarningsAlertJob`, `MacroAlertJob`; pagina `settings/alerts.tsx` | ✅ |
| Kill switch / halt | Halt globale (Q28–45) | `halt.changed`, comandi halt in `runtime/commands.py` | ✅ |
| Policy `next_check_date` formale | Fattori, intervallo massimo, eccezioni, spiegazione del PM (board 🟠) | solo la data; nessun vincolo di intervallo | 🟡 |
| Trigger engine con `TriggerEvent` normalizzato e dedup | Coda unica di priorità con chiave di dedup ([[system/orchestration/trigger-engine]], 2026-06-06) | `TaskSource` + cooldown per ticker; nessuna tabella eventi trigger | 🔀 (sostituito di fatto dal modello a task) |
| Screening deterministico dell'universo | Quick Thinker che scrive `screening_score` ([[system/orchestration/parallelism-design]]) | nulla: l'universo coincide con la watchlist | ❌ |
| Benchmark dinamico e rating-drift | Post-MVP | `analysis/portfolio_metrics.py` ha solo un benchmark statico | 💡 |

## 3. Ordini, rischio e costi

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| Bracket order con bozza ATR | Entrata proposta, size/TP/SL deterministici, agenti modificano solo i coefficienti `k` (2026-11-18) | `execution/order_draft.py`, `order_flow.py:30` `submit_bracket`, tool `set_coefficients` | ✅ |
| Invio subito, un'entrata attiva per (ticker, lato) | Bozza uguale idempotente, diversa sostituisce (`superseded`) (2026-12-08) | `execution/order_flow.py` | ✅ |
| Trailing stop ATR | `entry + k·ATR` poi `max − k·ATR`, mai giù | `execution/trailing.py`, `position_exits.py` | ✅ |
| Risk Gate parametrico | Ogni regola on/off con soglie da Settings, storico con chi/quando/perché; cassa 5% (2026-12-07/08) | `execution/risk_gate.py` (`rule.*.enabled`), `risk_limits.py` versionato, `settings/risk.tsx` | ✅ |
| Approvazione auto/manuale | Coda di approvazione umana per conti manuali | `approval_mode` in `config/settings_store.py` | ✅ |
| Riconciliazione broker | Submit a 2 fasi, fill a runtime spento, reconnect (R1–R4) | `execution/order_flow.py`, `runtime/broker_stream.py` | ✅ |
| `exit_reason` sui trade | Logging dei meccanismi di uscita da subito | `storage/office_db.py:141` | ✅ |
| Ritaratura dei `k` sull'ATR orario | Prima degli ordini reali (board, S9) | nessuna evidenza di ritaratura | 🟡 |
| **Emulatore commissioni** | Commissioni *expected* dal broker dentro rischio/rendimento e net EV (Luca 2026-12-06; "fondamentale" per Salvatore) | nessun riferimento a commissioni nel codice. La wiki ([[system/investment/cost-accounting]]) cita `CommissionModel.estimate` e `assess_costs` come esistenti: erano nel vecchio codice `tradingagents/`, rimosso | ❌ |
| Consuntivo post-fill e costo token per trade | Commissione e `token_cost` scritti sul trade | i token sono registrati per chiamata (`llm_calls`), non attribuiti ai trade | ❌ |
| Position sizing con `conviction_multiplier` e heat cap | [[system/investment/position-sizing]] | sizing a rischio fisso nel draft; nessun moltiplicatore di conviction né heat cap | 🔀 |
| Kelly frazionario | v3 | — | 💡 |

## 4. Dati

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| OpenBB unico layer dati | Tutti i vendor via OpenBB, Yahoo compreso, niente adapter duplicati (Luca 2026-12-06) | `data/openbb_catalog.py` (introspezione), `data/openbb_gateway.py`; `GET /v1/read/data_catalog` | ✅ |
| Credenziali vendor dalla UI | La UI elenca tutti i campi credenziale dei vendor, vuoti da riempire, più chiavi custom libere; nessun check periodico (Luca 2026-12-07) | catalogo credenziali in `data/openbb_catalog.py`, `VendorCredentialUpsert` in `runtime/http.py:164` | ✅ |
| Estrattori automatici news | Alpaca News + OpenBB che alimentano il DB (canvas, 2026-12-07) | `NewsIngestionJob`, `data/providers/alpaca_news.py`, `rss_news.py` | ✅ |
| Estrattore adattivo | Frequenza più alta vicino al target, rate limit rispettati | `data/adaptive.py` | ✅ |
| Retention e downsampling | Barre orarie 90 gg, giornaliere 5 anni, news complete 90 gg, log LLM 180 gg | `storage/retention.py`, `[retention]` in `office.toml` | ✅ |
| Interfaccia `Vendor` standard | ADR 0007 §9: ogni vendor dichiara tipi di dato, credenziali ed esecuzione; scelto per conto e tipo dal cockpit | ci sono provider separati (`MarketDataProvider`, `AlpacaNewsProvider`, `RSSNewsProvider`) senza contratto comune | 🟡 |
| Adapter Alpaca market data diretto | Doveva sparire a favore di OpenBB | `data/providers/alpaca_market_data.py` ancora presente | 🔀 (da decidere se tenerlo) |
| Materializzazione derivati (SMA v1, outbox) | Card ✅ nella board | introdotta in `6ae11e0`, rimossa con il prototipo in `384362b`; oggi gli indicatori si calcolano al volo (`analysis/indicators.py`) | 🔀 (board falsa) |
| Real-time first + write-through, coda per vendor con check di presenza | [[system/data/data-layer]] 2026-06-02/05 | cache di mercato e refresh sì, coda per vendor no | 🟡 |
| Fallback multi-provider, freshness SLA | Proposta aperta | `VendorBackoff`, nessun fallback | ❌ |
| Indicatori condivisi + tool per crearne di nuovi | Issue #44: un catalogo per grafico, Luca e agenti | catalogo fisso in `analysis/indicators.py` | ❌ |
| Mappatura capability OpenBB completa | Issue #18 | catalogo presente, schede per vendor no | 🟡 |
| RAG / memoria semantica, PostgreSQL + pgvector | Feature futura prioritaria (board 🟠) | nulla, SQLite | 💡 |

## 5. Quant, strategia e backtest

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| Indicatori puri | SMA, EMA, RSI Wilder, MACD, ATR Wilder, pivot | `analysis/indicators.py` | ✅ |
| Metriche di portafoglio | Sharpe, Sortino, drawdown, win rate | `analysis/portfolio_metrics.py` sul portafoglio reale | ✅ |
| **Strategia MVP codificata** | Trend following orario long-only: breakout 20 barre, EMA50, volume 1,2×, stop 2·ATR, trailing 3·ATR, rischio 0,5% ([[strategy/methods/trend-following]], PROPOSTA) | nessuna regola codificata: le decisioni sono degli agenti LLM | ❌ |
| **Motore di backtest** | VectorBT, metriche obbligatorie, costi minimi 10 bps, nessun LLM in simulazione (DECISO) | nulla | ❌ |
| Backtest continuo per tarare le soglie | Job asincrono separato dal ciclo | nulla | ❌ |
| Protocollo di validazione | Train/validation/test, walk-forward, benchmark SPY | nulla | ❌ |
| Studio Qlib / QuantLab / TradingAgents | Schede di riuso | nessun codice (il riuso di TradingAgents è stato superato: codice nostro, ADR 0002) | 🔀 |
| Backtest utente nella UI | Post-MVP | — | 💡 |
| Alphaspread dentro (DCF + target price) | DCF costruito da noi, valore intrinseco e target price automatici, partendo da librerie GitHub (Luca 2026-12-06) | nulla; nessuno scouting registrato | 💡 |

## 6. Cockpit

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| Sei pagine | Assistente, Ufficio, Terminale, Notizie, Portafoglio, Configurazioni (2026-11-20) | `frontend/src/app/pages`: `assistant`, `agents`+`agent-detail`, `markets`+`instrument`, `news`, `portfolio`, `settings` (+ `home`, `decisions`) | ✅ (nomi inglesi) |
| Collega jolly ovunque | Luca legge e scrive gli stessi ambienti degli agenti via Runtime | comandi su watchlist, chat, news, annotazioni; comandi `say`, `enqueue_task` | ✅ |
| Ufficio | Panoramica, più chat per agente, tool call espandibili live, scrivere agli agenti, assegnare task, costi e token; niente pausa (2026-11-22) | `agents.tsx`, `agent-detail.tsx`; eventi `tool.started`/`tool.finished` (`tools/environment.py:247`); costi/token da `llm_calls` (`runtime/queries.py:342`) | ✅ |
| Terminale su TradingView | lightweight-charts come ambiente del Technical, disegni condivisi con autore, niente order book | `lightweight-charts 5.3` + `lightweight-charts-drawing`; `UpsertAnnotation`/`StrikeAnnotation` in `runtime/commands.py:61` | ✅ |
| Notizie con gli stessi tool degli agenti | Leggere, filtrare, inviare news agli agenti | `news.tsx` | ✅ |
| Portafoglio professionale | Statistiche, allocazione, posizioni, trade, performance, vincoli di rischio | `portfolio.tsx`: allocazione per settore contro limiti, attribution per posizione/settore/agente, equity, benchmark | ✅ |
| Configurazioni, account, alert, risk | Tutto dal browser | `settings.tsx`, `settings/accounts.tsx`, `alerts.tsx`, `risk.tsx` | ✅ |
| Demo GitHub Pages | Toy data, `HashRouter`, `DemoRuntimeClient` isolato | `demo-client.ts`, `demo-data.ts`, `.github/workflows/pages.yml` | ✅ (attivazione Pages manuale) |
| Login e primo avvio | Password dal browser, `reset-password` | `frontend/src/app/auth`, `storage/auth.py` | ✅ |
| Direzione visiva | `PRODUCT.md`: tema unico scuro, stile Legend, "Apple-like" (2026-11-21) | `DESIGN.md` + `docs/design-system/DECISIONS.md`: banking app monocromatica, chiaro di default + scuro, "no financial terminals" | 🔀 (la doc di prodotto non è stata aggiornata) |
| Timeline di alert e attività | Issue #26 | timeline per strumento in `instrument.tsx`; nessuna timeline globale | 🟡 |
| Storico e autovalutazione trade | Issue #25 | trade e attribution sì, autovalutazione no | 🟡 |
| Sezione Evaluation | Performance, costo per token, valutazione degli specialisti, da ideare | solo costi/token per agente nell'Ufficio | ❌ (post-MVP) |
| Mappa geografica con metriche per area | Salvatore 2026-12-06; per l'agente anche come query numerica (`performance_country(...)`), non screenshot | nulla | 💡 |
| Torta asset allocation equity/bond/commodities/cash | Salvatore 2026-12-06 (multi-asset: broker definitivo) | nulla (solo settori) | 💡 |
| Grafico settori con metriche proprie | Salvatore 2026-12-06 | allocazione e P&L per settore presenti; metriche per settore no | 🟡 |
| Registro transazioni | Salvatore 2026-12-06 | lista trade e ordini broker in Portafoglio; nessun registro unico di movimenti e commissioni | 🟡 |
| Toolset del Technical sul grafico, efficiente in token (stile ds4) | Visione 2026-11-20, non un progetto MCP | gli agenti leggono e scrivono annotazioni; nessun controllo pieno di grafico, timeframe, indicatori | 💡 |
| Configuration & State Agent conversazionale | Post-MVP | il Bridge propone azioni con conferma, non modifica la configurazione | 💡 |
| Notifiche email/Telegram degli alert | Issue #31 | nulla nel Runtime; `telegram-claude/` è un bridge separato verso Claude | ❌ |

## 7. Piattaforma

| Feature | Come la volevi | Nel codice | Stato |
|---|---|---|---|
| Runtime unico single-writer | ADR 0003: HTTP + SSE, event log, lock OS, CLI client sottile | `runtime/`, `interface/cli.py` | ✅ |
| Container unico che serve il cockpit | ADR 0007 §1 | `Dockerfile.engine`, `compose.engine.yaml`; in produzione su tailnet (porta 4318) | ✅ |
| Multi-account in un processo, un DB per conto | ADR 0007 §6 | `runtime/supervisor.py`, `storage/control.py` | ✅ |
| Segreti cifrati, solo ultime 4 cifre | ADR 0007 §7 | Fernet + `master.key` in `storage/control.py` | ✅ |
| Pulsante «Riavvia conto», conti incompleti in `needs_setup` | ADR 0007 §8 | `runtime/http.py:1236` | ✅ |
| Adozione del DB esistente come primo conto | ADR 0007 §10 | conto «Main» adottato (hot-cache 2026-12-08) | ✅ |
| CI, release manuale, flusso issue → PR | AGENTS.md | `.github/workflows/ci.yml`, `release.yml` | ✅ |
| Revisione log giornaliera | Timer 07:30, modello gratuito in sola lettura, issue `[log-review]` | `ops/log-review/`, issue #50–#54 | ✅ |
| Repo unico «AI Fund» con wiki | Idea 2026-11-20 | fatto: `raw/`, `wiki/` e codice nello stesso repo (issue #28 ancora aperta) | ✅ |
| **Nessun file di configurazione** | ADR 0007 §2 e slice 4: eliminare `.env`, `.env.example`, `config/office.toml`; default nel codice, il resto nel DB | `config/office.toml` e `.env.example` ancora versionati; `bootstrap.py:523`, `config/office_settings.py:234` e `execution/risk_limits.py:308` li usano come default | 🟡 |
| Un comando per backend + frontend in sviluppo | Issue #11 | `scripts/dev.sh` | 🟡 (issue aperta) |
| Prova reale su Minisforum prima di ordini reali | Ultimo gate (board 🔴) | produzione paper attiva; la prova formale non è registrata | 🟡 |
| Autenticazione forte / installazione in stile OmniRoute | Issue #12, #13 | password + sessioni; niente 2FA, niente CLI di installazione | 💡 |

## 8. Divergenze da decidere

1. **Conviction float vs enum.** La wiki ha deciso un enum a 5 livelli che scala il sizing; il codice usa un float 0–1 che non tocca il sizing. Scegliere e allineare codice o wiki.
2. **Costi.** L'emulatore commissioni è una decisione di Luca, ma il codice di stima è sparito con il vecchio prototipo e la wiki lo dà ancora per esistente. È il gap con più impatto sulle decisioni reali (net EV, R:R al netto).
3. **Strategia e backtest.** La strategia MVP è decisa ma non codificata, e il backtest VectorBT è DECISO ma assente: oggi non c'è modo di misurare se le decisioni degli agenti battono una regola semplice o il benchmark.
4. **Direzione visiva.** `PRODUCT.md` (scuro, Legend, terminale pro) contraddice `DESIGN.md` e `DECISIONS.md` (banking app chiara, "no financial terminals"). Il codice segue i secondi.
5. **Zero-config incompleto.** `office.toml` resta la fonte dei default; ADR 0007 voleva i default nel codice. Due fonti di verità, il rischio che l'ADR voleva evitare.
6. **Vendor layer.** Manca il contratto comune `Vendor`; l'adapter Alpaca market data diretto sopravvive alla regola "solo OpenBB".
7. **Trigger engine.** La spec a `TriggerEvent` con dedup è stata di fatto sostituita da task + cooldown. Va registrata come superata, non lasciata aperta.

## 9. Documentazione non allineata al codice

> **Aggiornamento 2026-12-11**: board, pagine con moduli rimossi, link ai duplicati e `PRODUCT.md` (Bridge, gap backend) sono stati allineati, vedi [[_meta/log]]. Copie radice eliminate e #23 chiusa; restano #21 (test riconnessione, taratura `k`), #28 e la scelta del tema in `PRODUCT.md`.

- **Board**: S9 "da fare" e Bridge "dopo il cockpit" sono già nel codice; la card SMA v1 ✅ si riferisce a codice rimosso; la sezione "Priorità operative 2026-11-04" (verificare i sei agenti, definire il grafo) è superata dai fatti.
- **Issue GitHub**: probabilmente chiudibili o da aggiornare #10 (Docker Compose), #11, #14 (cockpit collegato al Runtime), #15 (credenziali), #21 (alert/trailing a chiusura barra), #23 (Bridge), #24, #28 (repo unico).
- **Wiki con moduli inesistenti**: [[system/investment/cost-accounting]], `wiki/system/position-sizing.md`, `wiki/system/parallelism-design.md` e [[system/orchestration/universe-watchlist]] citano `tradingagents/…`, `brain/director.py` come implementati.
- **Pagine duplicate**: in `wiki/system/` ci sono copie radice di pagine già spostate nelle sottocartelle (`position-sizing`, `parallelism-design`, `agent-behaviors`, `trigger-engine`…), con stati diversi (es. "implementato" contro "proposta").
- **`PRODUCT.md`**: Bridge "implementato più tardi", tema scuro unico, gap di backend (annotazioni, stream tool, equity) ormai chiusi.

## 10. Prossimi passi proposti

1. Allineare board, issue e pagine wiki con i moduli inesistenti (lavoro di sola documentazione, nessun rischio).
2. Decidere conviction (enum o float) e collegarla al sizing.
3. Emulatore commissioni: stima pre-trade dal broker nel draft e nel Risk Gate (net R:R), consuntivo post-fill sul trade.
4. Codificare la strategia MVP come baseline deterministica e aggiungere un backtest minimo (anche prima di VectorBT) per confrontare agenti e regola.
5. Chiudere ADR 0007: default solo nel codice, rimozione di `office.toml`/`.env.example`, contratto `Vendor`.
6. Aggiornare `PRODUCT.md` alla direzione visiva corrente.
