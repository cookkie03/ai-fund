---
title: Cost Accounting a runtime — commissioni + token
type: build
tags:
  - cost-accounting
  - build
  - execution
  - software
created: 2026-06-06T00:00:00.000Z
updated: 2026-07-13T00:00:00.000Z
status: draft
priority: medium
area: software
related:
  - '[[system/execution/execution]]'
  - '[[system/agents/agents]]'
  - '[[system/quant/learning-feedback-loop]]'
  - '[[system/investment/position-sizing]]'
confidence: medium
---

# Cost Accounting a runtime — commissioni + token

> Issue di riferimento: #187 (dopo l'MVP). Richiesta di Luca del 2026-12-31: la commissione è legata al prezzo ed entra in ingresso, uscita, profitti e perdite e metriche derivate.

> **Scope:** si conservano commissioni e consumo/token reali come dati di audit, utili a stimare costi futuri. Stima preventiva fine, net-EV e metering completo sono **Post-MVP**; questa pagina è una spec, non stato del repository esterno.

> **Da pensare (input di Luca 2026-06-06): come considerare le commissioni quando il software è in running.** Le decisioni d'impianto ci sono già — *transaction cost auto-adattivo* (no hardcoded) e *token cost = commissioni* (net performance) — ma manca il **come** entrano nelle decisioni a runtime. Qui la proposta.

## Le decisioni esistenti (cornice)
- **Transaction cost auto-adattivo**: nessun costo hardcodato; si legge la commissione reale del momento (broker/asset/size). → [[system/foundation/decision-log]] (2026-06-02).
- **Token cost = commissione**: il costo dei token OpenRouter, convertito in $/€, è trattato come una commissione del broker e sottratto dal profitto atteso. → [[system/agents/agents]].

## Proposta: gestione in tre momenti

### 1. Pre-trade (stima) — entra come guardrail
- Ogni broker espone un `CommissionModel.estimate(order) -> cost` che legge la fee reale del momento (broker · asset · size · spread). Vive nell'**adapter broker** ([[system/execution/execution]]).
- Si stima anche il **token-cost del ciclo** (token usati × prezzo modello).
- Si calcola il **net expected value** = payoff atteso − commissione − token-cost.
- **Guardrail "R:R al netto dei costi"**: se il payoff non copre i costi (o l'EV netto < soglia), **no-trade**. È un check deterministico nel Trade/Risk gate, accanto al guardrail R:R già esistente.

### 2. Post-fill (consuntivo) — si registra il reale
- Dalla conferma del broker si legge la **commissione effettivamente pagata**; si chiude il **token-cost effettivo** del ciclo.
- Si scrivono sul `trade` (es. campi `commission`, `token_cost`) o in una tabella `costs` dedicata → net performance reale, non stimata.

### 3. Accounting & learning
- La **net performance reale** alimenta la rendicontazione (portfolio_state) e il [[system/quant/learning-feedback-loop]] (un'alpha che non copre i costi va smascherata presto).

## Token metering
- Tracciare i token per ciclo (usage di OpenRouter) → convertire in valuta → **attribuire ai trade del ciclo** (un ciclo può produrre 0..N trade; ripartire o imputare al ciclo).
- **Budget per ciclo** (opzionale): un tetto di token/costo per ciclo come freno anti-overtrading; si lega ai criteri "info sufficienti" del PM ([[system/orchestration/parallelism-design]]).

## Dove vive (riassunto)
| Pezzo | Dove |
|-------|------|
| `CommissionModel.estimate` | **assente** — da scrivere (vecchio adapter `tradingagents/broker/` rimosso) |
| net-EV / R:R-after-cost check | funzione Trade / Risk gate ([[system/execution/execution]]) |
| campi costo (`commission`, `token_cost`) | storage (`trades` o tabella `costs`) |
| token meter | wrapper LLM / client OpenRouter |

## Stato
> ❌ **Non implementato (verificato 2026-12-11)** — la prima implementazione alpha v0 (`tradingagents/broker/commission.py`, `tradingagents/execution/costs.py`, guardrail net-EV) è stata rimossa con la ripartenza e nel codice attuale non c'è alcun modello di commissioni né controllo net-EV. L'emulatore descritto sotto va scritto da zero. Vedi [[syntheses/feature-gap-2026-12-11]] §3.

### Novità dalla chat 2026-12-06 (Luca → Salvatore)
Luca propone un **emulatore di commissioni**: prendere dal broker le commissioni *expected* e includerle nei calcoli rischio/rendimento (net EV e R:R al netto dei costi), non solo come guardrail di blocco. Salvatore conferma: le commissioni sono fondamentali. Questo riprende l'impianto del vecchio `CommissionModel.estimate` (oggi rimosso) rendendo esplicito il costo atteso dentro il processo decisionale del PM, non solo come gate pre-trade.

Resto **aperto / da progettare**. Card in [[artifacts/project-board]]; decisione in [[system/foundation/decision-log]].

