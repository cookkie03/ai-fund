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
| Quantità dell'operazione | quantità ottimale di partenza, quantità finale, motivo della differenza, esito del Risk Gate | #183 |
| Conferme degli specialisti | per ogni ciclo: confermato, aggiornato, non verificabile | #189 |
| Vista del processo | il ciclo come grafico, solo da guardare | #69, O30 |
| Lavoro in corso | «a che punto sei?» senza interrompere; contesto occupato | O39, O44 |
| Ricorrenze | controlli creati dall'utente; pausa dopo errori ripetuti | O25–O28 |
| Agenti | identità, istruzioni, modello e riserve, skill, permessi, duplica | O32, O34, O40, O41 |
| Report | report di mercato scritti dagli agenti; esportazione in PDF e Markdown | O46, T54 |
| Ricerca titoli | filtri per criteri, da cui aggiungere alla watchlist | T38 |
| Fonti di ogni numero | da dove viene un dato e di quando è | T40 |
| Aggiornamenti e copie | novità della versione, aggiornamento, ripristino guidato | O51–O53, T56 |
| Pannello laterale a schede | dettagli accanto alla pagina senza perderla | O48 |

## Dopo l'MVP: lasciare spazio, non disegnare ora

Più utenti e più broker in un portafoglio (#186), commissioni (#187), altri strumenti (#62), più mercati e fusi orari (#84), settori (#188), skill che migliorano da sole (#184), altri runtime (#68).

## Primi passi

1. Guardare insieme le schermate vere di OpenBot e segnare quelle che Luca preferisce. Finora lo stile è stato studiato su codice e testi.
2. Mappa delle pagine: cosa sta in primo livello, cosa dentro un'altra pagina.
3. Disegni delle superfici principali, con stati vuoto, in caricamento e in errore.
4. Design system aggiornato, tema chiaro e scuro, computer e telefono.

## Da riconciliare

- La issue #75 prende come riferimento Visual Studio Code e chiede di usare Impeccable. OpenBot è il riferimento più recente per l'esperienza: Luca conferma come unirli.
- Oggi le conversazioni nel cockpit sono in sola lettura e si scrive tramite il Bridge.
- Il nome del prodotto è nella issue #73.

## Prompt per aprire la chat

```text
Sei un senior product designer, esperto di UX/UI per strumenti professionali
complessi: finanza, monitoraggio, agenti AI. Ti commissiono il redesign completo
del cockpit di AI Fund. Io sono il cliente: lavora come faresti con un incarico
vero, dalla scoperta alla consegna.

IL PRODOTTO
AI Fund è un ufficio di agenti AI che analizza titoli, discute e propone
operazioni entro limiti di rischio fissi. Lo uso io, da solo, da computer e da
telefono. Devo capire in pochi secondi cosa succede, perché, quanto sto
rischiando e cosa richiede la mia attenzione.

COSA VOGLIO
L'esperienza che ho avuto con OpenBot: ogni cosa ha il suo posto e un aspetto
che ne richiama la funzione. Un prodotto curato e solido, con molte
impostazioni ma facile da usare. Riprendi i principi, non copiarne grafica o codice.

DA LEGGERE PRIMA
- wiki/artifacts/handoff-redesign.md
- wiki/artifacts/catalogo-tradingagents-openbot.md, §2.10 e §2.11
- PRODUCT.md, docs/frontend.md, il cockpit attuale e la issue 75
Se i primi due mancano, sono nel ramo claude/friendly-shirley-bc488a (PR 182).

COME PROCEDERE
Una fase alla volta. Alla fine di ognuna mostrami il risultato e aspetta il mio ok.
1. Scoperta: esamina il cockpit attuale e guardiamo insieme le schermate di
   OpenBot che preferisco. Fammi le domande che servono.
2. Brief: obiettivi, problemi trovati, principi di design, cosa resta e cosa cambia.
3. Struttura: mappa delle pagine, navigazione e percorsi principali.
4. Direzione visiva: 2 o 3 proposte davvero diverse sulla stessa schermata, con
   pro, contro e la tua raccomandazione.
5. Design system: colori, caratteri, spazi, componenti, tema chiaro e scuro.
6. Schermate: tutte le superfici del documento, su computer e telefono, con gli
   stati vuoto, in caricamento, in errore e con molti dati.
7. Prototipo navigabile dei percorsi principali e consegna per lo sviluppo.

COME LAVORARE
- Fammi vedere, non solo descrivere: disegni e prototipi con esempi realistici,
  indicati come dati di prova.
- Motiva le scelte e dimmi con franchezza quando una mia idea peggiora il prodotto.
- Evita l'aspetto da modello generico: ogni elemento deve avere uno scopo.
- Cura leggibilità, contrasto, uso da tastiera e coerenza. Denaro, rischio e
  azioni irreversibili devono essere sempre inequivocabili.
- Tieni conto della base tecnica: React, Tailwind e shadcn/ui.
- Niente codice del prodotto finché non approvo il design.
- Parlami in italiano semplice. I testi dell'interfaccia sono in inglese.
- Registra le decisioni nella wiki man mano che le prendiamo.

Comincia dalla fase 1.
```
