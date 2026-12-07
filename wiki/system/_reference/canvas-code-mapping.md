---
title: Canvas → Codice — mappa di allineamento
type: synthesis
tags:
  - code-alignment
  - trading-agent
  - architecture
  - software
created: 2026-06-07T00:00:00.000Z
updated: 2026-12-07T00:00:00.000Z
status: active
related:
  - '[[artifacts/architettura.canvas]]'
  - '[[system/_reference/fork-gap-analysis]]'
  - '[[system/agents/agents]]'
  - '[[system/data/data-layer]]'
confidence: high
area: software
---

# Canvas → Codice — mappa di allineamento

> Verifica che il codice di `ai-fund` (branch `claude/production-readiness`, in esercizio su
> https://fund.tail0f7f67.ts.net, conto `Principale` su Alpaca **paper**) rispetti
> `architettura.canvas`. ✅ = implementato e verificato in produzione · 🟡 = parziale · 🔴 = da fare.
> Aggiornata il 2026-12-07.

## DB centrale → `storage/office_db.py` (SQLite, un DB per conto)
| Canvas | Codice | |
|--------|--------|--|
| market · prezzi di mercato | `prices_ohlcv` | ✅ |
| market · indicatori macro | `macro_series` (CPI, core CPI, disoccupazione, EFFR, Treasury 3M/2Y/10Y/30Y, spread 10Y-2Y, PIL reale) | ✅ |
| market · news | `news` (Alpaca News + RSS, dedup per URL) | ✅ |
| market · insider trading | `insider` (SEC Form 4) | ✅ |
| market · calendario economico | `econ_calendar` + `calendar_events` | ✅ |
| market · tassi di cambio (FX) | `macro_series` id `FX_EURUSD`, `FX_GBPUSD`, … | ✅ |
| (fondamentali, ratio, rating, anagrafica, settori) | `fundamentals`, `ratios`, `ratings`, `securities`, `sector_performance` | ✅ |
| technical · states | `ticker_state` + `dossier_versions` (tesi, analisi, bozza) | ✅ |
| technical · log | `events`, `llm_calls`, `tool_calls`, `messages` | ✅ |
| technical · transactions | `orders`, `order_events`, `trades` | ✅ |
| technical · report | — (decision log 2026-11-18: niente report di performance; il report diagnostico "cosa va male" del learning loop non è ancora costruito) | 🔴 |
| rendicontazione · liquidità/distribuzione/P&L | `portfolio_snapshots` | ✅ |
| watchlist | `watchlist` (lista iniziale di 10 titoli, poi gestita dagli agenti) | ✅ |

## Extraction → `data/`
| Canvas | Codice | |
|--------|--------|--|
| Extractors set (estrai/calcola/immetti) | `data/providers/openbb.py` (OpenBB unico strato dati) + `data/cache.py` + `data/refresh.py` | ✅ |
| Vendor senza chiave di default, FRED con chiave | OECD / Federal Reserve / SEC / yfinance / Nasdaq; FRED `fred_series` quando il conto ha `fred_api_key` | ✅ |
| `<agent> → Extractors set → DB` (chiamata autonoma) | tool per ruolo in `tools/environment.py` (leggono dalla cache, che scarica se manca) | ✅ |
| Adaptive extractor (rate-limit/frequenza) | `data/adaptive.py`: intervallo per tipo e ticker; prezzi e news al passo base se il titolo è in portafoglio o entro 1 ATR da entrata/stop/target, fino a 4x se lontano o a mercato chiuso; pausa con backoff esponenziale (1 min → 1 h) sui rate limit, persistita in `system_state`; `DataRefreshJob` dorme fino al primo elemento dovuto | ✅ |
| Stato degli estrattori visibile | `GET /v1/read/extractors` + tabella Extractors in Settings | ✅ |
| Deduplicazione uniforme di OGNI info salvata | per tabella (chiavi uniche, dedup news per URL) | 🟡 |
| Market Alert / calendar tool → calendario | job di alert (`alert_price`, `alert_earnings`, `alert_calendar`) → `scheduled_tasks` | ✅ |

## Desk → `workflows/cycle.py` + `prompts/`
| Canvas | Codice | |
|--------|--------|--|
| Analyst Research (Market + Sentiment) | `market_analyst`, `sentiment_analyst` | ✅ |
| Analyst Technical (Tecnico + Fondamentali) | `technical_analyst`, `fundamental_analyst` | ✅ |
| Risk Analyst (statuto, bear) | `risk_analyst` | ✅ |
| Coordinamento per titolo | agente `ticker:<SYM>`: interroga il desk con `send_message`, scrive la tesi, `submit_proposal` (buy/sell richiedono il contributo di Technical e Risk nel ciclo) | ✅ |
| ogni agente ha i suoi tool e li chiama | `AgentEnvironment.tools_for(role)` | ✅ |
| Watchlist come toolset di tutti gli agenti | `watchlist_get` / `watchlist_add` / `watchlist_remove` (nessun limite, nessun job di revisione) | ✅ |

## Orchestrazione & esecuzione
| Canvas | Codice | |
|--------|--------|--|
| Portfolio manager (CEO) orchestratore | `portfolio_manager`: `decide_proposal` / `accept_order` / `defer` | ✅ |
| alert → PM | `scheduled_tasks` consegnati dal runtime (`runtime/jobs.py`) | ✅ |
| Investment State (gate completezza) | gate in `submit_proposal` + bozza deterministica | ✅ |
| Trade (deterministico) | `execution/order_draft.py` (dimensione dal rischio ATR, limitata alla posizione massima del Risk Gate) | ✅ |
| Risk Gate sovrano | `execution/risk_gate.py` + limiti versionati `execution/risk_limits.py` | ✅ |
| Trade → transactions | `execution/order_flow.py`; a mercato chiuso l'ordine resta `queued` e `ReleaseQueuedOrdersJob` lo invia all'apertura | ✅ |
| Broker definisce il conto (multi-account) | `storage/control.py` + `runtime/supervisor.py` (un runtime per conto) | ✅ |
| Configurazione nel DB, dal frontend | `settings_versions` (per agente: modello, endpoint, effort, budget giornaliero) | ✅ |
| Fallback LLM | `FallbackBackend` in `bootstrap.py` sugli altri endpoint del conto (401/402/403/404/429, errori transitori) | ✅ |

## Sintesi
Il percorso completo del canvas gira in produzione: estrattori adattivi → DB centrale → desk
coordinato dall'agente del titolo → proposta → PM → Risk Gate → ordine Alpaca paper (primo ordine:
MSFT, 22 azioni, ciclo #18 del 2026-12-07, in coda fino all'apertura). Resta 🔴 il nodo **report**.
