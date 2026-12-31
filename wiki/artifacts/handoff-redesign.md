---
title: Redesign del cockpit — documento di partenza
type: artifact
tags:
  - frontend
  - design
created: 2026-12-31
updated: 2026-12-31
status: active
related:
  - '[[artifacts/catalogo-tradingagents-openbot]]'
  - '[[system/foundation/decision-log]]'
---

# Redesign del cockpit — documento di partenza

Serve ad aprire la chat del redesign senza rispiegare tutto. Le scelte sono in [[artifacts/catalogo-tradingagents-openbot]] (§2.10 stile, §2.11 esperienza d'uso) e nel [[system/foundation/decision-log]] del 2026-12-31. La issue principale è #75.

## Regola

**Prima si disegna, poi si programma** (Luca, 2026-12-31). Il codice parte dopo la PR #181, che porta il progetto in TypeScript.

## Obiettivo

Riprendere l'esperienza di OpenBot: ogni cosa ha un posto e un disegno che ne richiama la funzione. Si prendono le idee, non il codice né la grafica: la licenza di OpenBot non lo permette.

## Superfici nuove o da rifare

| Superficie | Cosa deve mostrare | Issue |
|---|---|---|
| Agenti e thread | agenti e, sotto ciascuno, i suoi thread con stato e ultima attività | #189 |
| Dossier del ticker | «Oggi» (Investment State) e «Memoria», versioni, fonti, note dell'utente | #189 |
| Dibattito | risultato nel dossier; turni solo nel registro del ciclo | #183 |
| Dati | ogni tipo di dato con la sua forma, freschezza, copertura, ordine delle fonti; vista «Fonti» con chiavi e prova | #185 |
| Provider LLM | chiavi, accesso con ChatGPT, modelli, consumi, riserve | #185, #191 |
| Runtime | quali agenti ci girano | #185 |
| Broker | conti, stato, strumenti e dati offerti | #185, #62 |
| Skill | per agente, da GitHub, versioni, pulsante «Update» | #80, #81 |
| Domande degli agenti | coda persistente, risposta quando si vuole | #190 |
| Costi | per ciclo, agente e decisione | #185 |
| Registro delle modifiche | chi ha cambiato cosa e quando | catalogo, O49 |

## Primi passi

1. Guardare insieme le schermate vere di OpenBot e segnare quelle che Luca preferisce. Finora lo stile è stato studiato su codice e testi.
2. Mappa delle pagine: cosa sta in primo livello, cosa dentro un'altra pagina.
3. Disegni delle superfici principali, con stati vuoto, in caricamento e in errore.
4. Design system aggiornato, tema chiaro e scuro, computer e telefono.

## Da riconciliare

- La issue #75 prende come riferimento Visual Studio Code e chiede di usare Impeccable. OpenBot è il riferimento più recente per l'esperienza: Luca conferma come unirli.
- Oggi le conversazioni nel cockpit sono in sola lettura e si scrive tramite il Bridge.
- Il nome del prodotto è nella issue #73.
