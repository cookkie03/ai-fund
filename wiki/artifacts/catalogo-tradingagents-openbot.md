---
title: Catalogo TradingAgents + OpenBot — cosa prendere
type: artifact
tags:
  - trading-agent
  - multi-agent
  - architecture
  - roadmap
created: 2026-12-30
updated: 2026-12-30
status: draft
related:
  - "[[system/foundation/decision-log]]"
  - "[[artifacts/project-board]]"
  - "[[system/agents/agent-behaviors]]"
confidence: high
priority: high
area: software
---

# Catalogo TradingAgents + OpenBot — cosa prendere

Elenco di ciò che AI Fund può prendere da due repository, da spuntare con Luca. **Non è un piano di sviluppo**: nessuna voce è costruita.

**Fonti lette**: TradingAgents v1.0.4 (TypeScript) e v0.7.1 (la vecchia versione Python); OpenBot v0.98.0. Di TradingAgents sono stati letti tutti i testi delle skill. Di OpenBot (circa 15.800 file) sono stati letti la documentazione e il codice delle parti utili qui, non ogni file. La colonna «AI Fund» confronta con il ramo TypeScript della PR #181, ancora aperta.

**Scelta**: ✅ voluta da Luca (2026-12-30) · ⬜ da scegliere
**Consiglio**: *prendi* (va bene così) · *adatta* (idea giusta, forma diversa) · *dopo* · *no*

## Licenze

| Repository | Licenza | Cosa possiamo fare |
|---|---|---|
| TradingAgents | Apache-2.0 | Copiare testi e codice, conservando licenza e attribuzione e segnalando le modifiche |
| OpenBot | PolyForm Noncommercial 1.0.0 | Prendere le idee e riscriverle. Il codice copiato porterebbe con sé il divieto d'uso commerciale |

AI Fund non ha ancora una licenza.

---

# Parte 1 — TradingAgents: la tecnica finanziaria

## 1.1 Agenti

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| T1 | Agente = file Markdown | Nome, descrizione, strumenti, skill, passi massimi, modello «quick» o «deep»; il testo è il prompt | Prompt in Markdown, il resto nel codice | ✅ | prendi |
| T2 | Agenti creati dall'utente | Una cartella dell'utente, letta all'avvio | manca | ✅ | adatta: si creano dal cockpit e stanno nel DB |
| T3 | Quattro specialisti: equity, macro, quant, risk | Lavorano in parallelo, ognuno nel proprio contesto | sei ruoli fissi | ✅ Quant al posto di Technical | adatta: il Quant eredita stop e target (`k_stop`, `k_tp`) |
| T4 | Specialista chiamato solo se serve | L'agente principale decide chi coinvolgere | parziale (agente del ticker, sub-agent) | ⬜ | prendi |
| T5 | Modello veloce e modello profondo | Il lavoro semplice va al modello economico | modello per agente | ⬜ | prendi |

## 1.2 Metodi di ricerca (16 skill, tutte ✅)

Ogni skill è una cartella con un `SKILL.md`: quando usarla, passaggi, dati richiesti, forma del risultato, errori da evitare.

| N. | Skill | A cosa serve | Agente più adatto |
|---|---|---|---|
| T6 | company-snapshot | Quadro rapido di un'azienda | Fundamental |
| T7 | earnings-preview | Cosa conta prima dei conti trimestrali | Fundamental |
| T8 | earnings-review | Conti contro attese, qualità degli utili | Fundamental |
| T9 | filing-review | Lettura di 10-K e 10-Q, cambiamenti nei rischi | Fundamental |
| T10 | dcf-valuation | Valore dai flussi di cassa, con sensibilità | Fundamental |
| T11 | relative-valuation | Confronto dei multipli con aziende simili | Fundamental |
| T12 | scenario-analysis | Casi negativo, base e positivo | Fundamental, Risk |
| T13 | full-analysis | Analisi completa di un titolo | Agente del ticker |
| T14 | thesis-review | Avvocato del diavolo, «immagina che sia andata male», cosa smentirebbe la tesi | PM, Risk |
| T15 | macro-outlook | Tassi, inflazione, crescita | Market |
| T16 | market-brief | Sintesi della giornata di mercato | Market |
| T17 | sector-review | Settori forti e deboli | Market |
| T18 | technical-analysis | Trend, momento, volatilità | Quant |
| T19 | performance-comparison | Confronto fra titoli o con un indice | Quant |
| T20 | portfolio-review | Concentrazione, correlazioni, ruolo di ogni posizione | PM, Risk |
| T21 | risk-assessment | Rischio di una posizione o del portafoglio | Risk |

I testi citano gli strumenti di TradingAgents: vanno riscritti sui nostri. Il Risk Gate resta deterministico e nessuna skill può scavalcarlo.

## 1.3 Calcoli (tutti ✅)

Regola da prendere insieme ai calcoli: **il modello non fa conti a mente**, chiama uno strumento.

| N. | Cosa | Contenuto | AI Fund |
|---|---|---|---|
| T22 | Calcolatrice | Espressioni sui risultati già raccolti, per numero di riferimento | manca |
| T23 | Valutazione | DCF, WACC, tabella di sensibilità, multipli | manca |
| T24 | Rischio e rendimento per titolo | VaR 95%, Expected Shortfall, drawdown e recupero, Sharpe, Sortino, Calmar | solo in parte e sul portafoglio |
| T25 | Beta completo | Errore, R², alfa, tracking error, information ratio | solo beta |
| T26 | Rischio del portafoglio | Quanto rischio porta ogni posizione, numero effettivo di posizioni | manca |
| T27 | Ottimizzatore | Varianza minima, Sharpe massimo, parità di rischio, tetto per titolo | manca. Dà un suggerimento al PM, non ordini |
| T28 | Altri indicatori | Bollinger, ADX, stocastico, ROC, incroci con la data | ci sono SMA, EMA, RSI, MACD, ATR, pivot |

## 1.4 Dati

| N. | Cosa | Dettaglio | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| T29 | Testo dei documenti SEC | Elenco, documento intero, singole sezioni (rischi, commento della direzione) | solo numeri e insider | ✅ | prendi. SEC EDGAR è pubblica e gratuita |
| T30 | Ogni valore di bilancio legato al suo documento | Si risale al 10-K o 10-Q di origine | parziale | ✅ (con T40) | prendi |
| T31 | Rotazione dei settori e classifiche | Settori, titoli in rialzo, in ribasso, più scambiati | solo rendimento dei settori | ✅ | prendi |
| T32 | Quadro dei tassi | Curva dei rendimenti, inflazione attesa, spread di credito, banche centrali | parziale (FRED) | ⬜ | prendi |
| T33 | Materie prime, valute, cripto, fra mercati | Panoramiche pronte | parziale | ⬜ | dopo |
| T34 | Mercati predittivi (Polymarket) | API pubblica senza chiave, senza storico | manca | ✅ | prendi |
| T35 | Tauric API | Copre quasi tutto con una chiave sola | manca | ✅ | adatta: una fonte fra le altre, mai obbligatoria |
| T36 | Stime degli analisti e aziende comparabili | Servono alle skill di valutazione | consenso sì, comparabili no | ⬜ | prendi: senza, T11 non funziona |
| T37 | Investitori istituzionali | Oltre agli insider | solo insider | ⬜ | dopo |
| T38 | Ricerca titoli per criteri (screener) | Filtri su valori e settori | manca | ⬜ | prendi: aiuta la watchlist |
| T39 | StockTwits e Reddit *(v0.7.1)* | Umore degli investitori; filtro sulla pertinenza dei post | manca | ⬜ | adatta: solo per Sentiment, come segnale debole. Il filtro può usare Rizzo Flow in locale |

## 1.5 Affidabilità

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| T40 | Registro delle prove | Ogni risultato di uno strumento prende un numero; il testo lo cita con fonte e data | manca | ✅ | prendi per primo: serve a quasi tutto il resto |
| T41 | Dato mancante dichiarato | Mai riempito a memoria | c'è | — | tenere |
| T42 | I dati non sono istruzioni | Il testo di notizie e siti non può dare ordini all'agente | nessuna regola trovata nei prompt | ⬜ | prendi: indispensabile con MCP e testi esterni |
| T43 | Limiti con risposta finale | A fine passi, tempo o token l'agente chiude con ciò che sa | parziale (tetti, senza chiusura) | ✅ | prendi |
| T44 | Piano prima della ricerca | Scrive i passi e li segue | manca | ✅ senza approvazione | prendi: piano visibile, mai bloccante |
| T45 | Stessa richiesta fatta una volta sola | Nello stesso turno riusa il risultato | cache dei dati | ⬜ | prendi |
| T46 | Domanda all'utente | L'agente può chiedere un chiarimento | manca | ⬜ | adatta: solo in chat, mai nei cicli automatici |

## 1.6 Decisione e apprendimento

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| T47 | Decisione registrata | Cinque livelli, orizzonte, motivazione | cinque livelli decisi il 2026-12-21 | — | aggiungere l'orizzonte |
| T48 | Verifica contro l'indice | Dopo 5 sedute confronta con SPY e scrive una lezione | valutazione dei trade chiusi | ✅ con tempi a scelta | adatta: l'utente sceglie una o più scadenze e l'indice |
| T49 | Dibattito bull e bear *(v0.7.1)* | Due agenti si rispondono per N giri, un terzo giudica; «hold» solo se è davvero in equilibrio | tolto il 2026-05-26 | ✅ | adatta: vedi domanda 1 |
| T50 | Dibattito sul rischio a tre *(v0.7.1)* | Aggressivo, prudente, neutrale | tolto il 2026-05-29 | ⬜ | no: triplica i costi e il Risk Gate decide comunque |
| T51 | Prova sul passato *(v0.7.1)* | Valuta le decisioni su titoli e date passate | manca | ⬜ | dopo: il modello può già conoscere quel passato, quindi il risultato inganna |

## 1.7 Prodotto

| N. | Cosa | Scelta | Consiglio |
|---|---|---|---|
| T52 | `install.sh` con controllo SHA256 e prova di avvio | ✅ una riga | prendi, unito a O50 |
| T53 | Aggiornamento atomico | ⬜ | prendi |
| T54 | Report in PDF e Markdown | ⬜ | prendi: la scheda del ticker e il report del ciclo |
| T55 | Accesso con l'abbonamento ChatGPT | ⬜ | dopo: utile per i costi, dipende da Pi |
| T56 | Novità della versione mostrate dopo l'aggiornamento | ⬜ | prendi |
| T57 | Comando senza interfaccia, con uscita JSON | ⬜ | dopo |
| T58 | Interfaccia da terminale | ⬜ | no: c'è il cockpit |

---

# Parte 2 — OpenBot: architettura, funzioni e stile

## 2.1 Connettori (il punto centrale chiesto da Luca)

Da OpenBot: un catalogo in cui **ogni connettore è un file descrittivo** (nome, descrizione, icona, esempi di domande, indirizzo, tipo di accesso). Il segreto non sta mai nel file: lo inserisce l'utente al collegamento. Il catalogo ha 269 voci, fra cui Alpha Vantage, TradingView, Kensho (S&P Global), CoinGecko, Interactive Brokers e SnapTrade.

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| O1 | Pagina dei connettori | Catalogo, collega, scollega, prova | tabella delle fonti nel codice | ✅ | prendi |
| O2 | Server MCP | Remoti o locali, consegnati a ogni agente all'avvio della sessione | manca (#30) | ✅ | prendi |
| O3 | Accesso con chiave o con login nel browser | OAuth con rinnovo automatico | solo chiavi | ✅ | prendi |
| O4 | Segreti cifrati e mascherati | Mai nei log né nei prompt | cifrati | ✅ | tenere, estendere ai connettori |
| O5 | Chi può usare cosa | Tutti gli agenti o solo alcuni | manca | ✅ | adatta: un connettore nuovo parte da nessun agente |
| O6 | Più account per lo stesso servizio | Una riga per account | conti Alpaca | ⬜ | dopo |
| O7 | Regole legate a un servizio | Istruzioni che riceve solo chi usa quel connettore | manca | ⬜ | prendi: per esempio «prezzi in ritardo di 15 minuti» |
| O8 | Avvio pigro dei server MCP | Il processo parte alla prima chiamata | manca | ⬜ | prendi: il PC è uno solo |
| O9 | Catalogo aggiornato senza nuova versione | Il catalogo si scarica a parte | manca | ⬜ | dopo |

**Proposta di definizione per AI Fund.** Tre tipi di componente, una sola pagina e le stesse azioni (attiva, configura, prova, assegna, aggiorna, rimuovi):

| Tipo | Cos'è | Esempi |
|---|---|---|
| Fonte dati | Alimenta il sistema e gli agenti con dati in forma nostra (ADR 0011) | SEC, Yahoo, FRED, Tauric API, Polymarket |
| Server MCP | Strumenti di altri, usati solo dagli agenti | TradingView, Kensho, Alpha Vantage |
| Skill | Istruzioni su come fare un lavoro | dcf-valuation, thesis-review |

Per ogni fonte dati si dichiara **tutto ciò che offre** (per SEC anche i testi, non solo i numeri), i parametri modificabili, i limiti d'uso e l'ordine di riserva. Le azioni sul broker restano fuori: **nessun connettore può inviare ordini**, passa tutto da bozza, Risk Gate e Order Flow. Vale anche per i server MCP dei broker, che offrono strumenti per gli ordini.

## 2.2 Skill

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| O10 | Skill per agente | Installa, disattiva, rimuovi per ogni agente | manca (#81) | ✅ | prendi |
| O11 | Importazione da GitHub | Si incolla un link, si vede l'anteprima, si installa la versione di un commit preciso | manca | ✅ | prendi |
| O12 | Cartella di `npx skills` | Legge le skill installate con quel comando | manca | ✅ | adatta: importazione dal cockpit, stesso formato |
| O13 | File di blocco con impronte | Si accorge se una skill installata è stata modificata | manca | ⬜ | prendi: serve agli aggiornamenti |
| O14 | Aggiornamento da GitHub | Per le skill da GitHub non ho trovato un controllo automatico di nuove versioni; c'è per quelle del loro catalogo e locali | manca | ✅ | da costruire: vedi domanda 2 |
| O15 | Versioni conservate | Ogni revisione resta, si può tornare indietro | manca | ⬜ | prendi |
| O16 | «Aggiungi anche ai nuovi agenti» | Elenco di skill iniziali | manca | ⬜ | prendi |
| O17 | Segnalazione dei problemi | Skill non valida, troppo grande, in conflitto | manca | ⬜ | prendi |
| O18 | Script nelle skill | Possono contenere programmi eseguibili | manca | ⬜ | no: solo testo, finché non c'è un ambiente isolato |

## 2.3 Miglioramento automatico e memoria (✅ interesse di Luca)

Come funziona da loro:

1. Dopo 20 turni, dopo 15 minuti di pausa o alla chiusura di una conversazione, un **modello economico senza strumenti** rilegge ciò che è successo.
2. Propone modifiche alla **memoria**: aggiungi, aggiorna, dimentica, archivia. Non tocca mai ciò che ha scritto l'utente.
3. Propone al massimo **una skill** per volta, e solo con un segnale preciso: una correzione dell'utente, una tecnica non ovvia che ha funzionato, una skill sbagliata. Aggiornare una skill esistente viene prima di crearne una.
4. Non diventano skill: guasti temporanei, lavori fatti una volta sola, tentativi mai riusciti.
5. Tre modalità: automatica, chiedi prima, spenta.

| N. | Cosa | AI Fund | Consiglio |
|---|---|---|---|
| O19 | Revisione in background | lezioni dopo i trade | adatta: a fine giornata e a trade chiuso, non ogni 20 turni |
| O20 | Memorie essenziali e cercabili | lezioni | prendi: poche sempre nel prompt, le altre si cercano |
| O21 | Archivio al posto della cancellazione | manca | prendi |
| O22 | L'utente vince sempre | da definire | prendi |
| O23 | Suggerimento di skill | manca | prendi in modalità «chiedi prima» |
| O24 | Correzione di una skill durante il lavoro | manca | no nei cicli di trading: cambierebbe le regole a metà decisione |

Differenza da tenere presente: in OpenBot il segnale è la correzione dell'utente, nel trading è il risultato, che è **rumoroso**. Una perdita non dimostra che il metodo sia sbagliato. Una skill si cambia dopo più casi simili e non dopo uno, e la valutazione T48 fornisce le prove.

## 2.4 Automazioni

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| O25 | Routine | Orario, modello dedicato, scadenza | cicli e task | ✅ in parte (T48) | prendi: l'utente crea ricorrenze sue |
| O26 | Controllo prima di svegliare l'agente | Uno script decide se c'è qualcosa di nuovo; se no, costo zero | avvisi sui prezzi | ⬜ | prendi: controlli nostri, non script liberi |
| O27 | Routine silenziosa | Se non c'è nulla da dire non scrive | manca | ⬜ | prendi |
| O28 | Serie di errori | Dopo 3 errori rallenta, poi si ferma, con tempi diversi per causa | ritentativi | ⬜ | prendi |
| O29 | Avvio da eventi esterni | Webhook firmati con filtri | avvisi interni | ⬜ | dopo |
| O30 | Flussi disegnati | Grafico di passi con agenti, condizioni, approvazioni, versioni | processo nel codice | ⬜ | adatta: una **vista** del processo (#69), non un editor |
| O31 | Proposte spontanee | Scadenze, risposte, idee, con orari scelti | briefing | ⬜ | dopo |

## 2.5 Agenti e collaborazione

| N. | Cosa | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|
| O32 | Agente con identità, istruzioni, memoria e modello propri, modificabili | parziale | ✅ (T2) | prendi |
| O33 | Creare o modificare un agente parlando | manca | ⬜ | dopo, con conferma |
| O34 | Modelli di agente, duplica, importa | manca | ⬜ | prendi «duplica», il resto dopo |
| O35 | Messaggi fra agenti e deleghe | c'è | — | tenere |
| O36 | Regole di comunicazione: niente conferme inutili, solo risultati e blocchi | da verificare nei prompt | ⬜ | prendi: riduce i token |
| O37 | Canale: discussione con un responsabile e un compito | agente del ticker | ⬜ | adatta: una stanza per ticker (#35) |
| O38 | Conversazioni laterali | manca | ⬜ | dopo |
| O39 | Domanda veloce mentre l'agente lavora | manca | ⬜ | prendi: «a che punto sei?» senza interrompere |
| O40 | Permessi: accesso pieno, solo area di lavoro, chiedi prima | approvazione degli ordini | ⬜ | adatta: per connettore, lettura o scrittura |

## 2.6 Modelli e costi

| N. | Cosa | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|
| O41 | Modelli di riserva in ordine, con ritorno automatico a quello scelto | manca (#103) | ⬜ | prendi |
| O42 | Cambio prima di finire la quota | manca | ⬜ | dopo |
| O43 | Consumi per agente, comprese le chiamate di servizio | tetto in dollari del Bridge | ⬜ | prendi: costo per ciclo, per agente, per decisione |
| O44 | Quanto è pieno il contesto | compattazione | ⬜ | prendi |
| O45 | Harness esterni (Claude Code, Codex) | c'erano in Python, assenti nel ramo TS | ⬜ | dopo (#68) |

## 2.7 Cockpit

| N. | Cosa | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|
| O46 | Pagine scritte dagli agenti, aggiornate da una routine | manca | ⬜ | prendi: report di mercato e schede |
| O47 | Dashboard a schede spostabili | pagine fisse | ⬜ | dopo |
| O48 | Pannello laterale a schede | parziale | ⬜ | prendi, nel redesign |
| O49 | Registro delle modifiche: chi ha cambiato cosa e quando | eventi e storico dei limiti | ⬜ | prendi: anche per skill, connettori e prompt |

## 2.8 Installazione e aggiornamenti

| N. | Cosa | Come funziona da loro | AI Fund | Scelta | Consiglio |
|---|---|---|---|---|---|
| O50 | Una riga `curl … \| bash` | Scarica la versione, la verifica, installa il servizio | Docker Compose | ✅ | adatta: lo script prepara Docker Compose e avvia, sempre sulla porta **4318** |
| O51 | Comandi `status`, `logs`, `restart`, `update` | Un solo programma | manca | ⬜ | prendi |
| O52 | Aggiornamento preparato e applicato a riposo | Scarica, controlla, aspetta che nessuno lavori | manca | ⬜ | adatta: mai a mercato aperto o con ordini in corso, con copia del DB prima |
| O53 | Copia, verifica e ripristino | Comandi pronti | copie automatiche | ⬜ | prendi il ripristino guidato |

La porta 4318 è quella che risponde oggi dietro il servizio Tailscale `fund`. Il valore predefinito del repository è 3000. La richiesta di `install.sh` supera la decisione «solo Docker Compose, nessun installer» del 2026-12-22.

## 2.9 Struttura del codice e metodo

| N. | Cosa | AI Fund | Consiglio |
|---|---|---|---|
| O54 | Contratti condivisi fra server e interfaccia | `api/contract.ts` | tenere |
| O55 | Direzione delle importazioni imposta dal lint | regola scritta | prendi: controllo automatico |
| O56 | Istruzioni per agenti in ogni cartella (`AGENTS.md`) | una sola | prendi, corte |
| O57 | Glossario del prodotto | c'è nella wiki | tenere |
| O58 | Un frammento di changelog per ogni modifica | note di versione | prendi, alimenta T56 |
| O59 | Componenti dell'interfaccia separati e visibili in Storybook | manca | dopo, nel redesign |
| O60 | Monorepo con molti pacchetti, Electron, Effect | un server e un frontend | **no**: troppo per un prodotto con un solo sviluppatore |

## 2.10 Stile (per la chat sul design system)

| Aspetto | In OpenBot |
|---|---|
| Colori | Quasi solo grigi: fondo `#1a1a1a`, superfici `#212121` e `#2a2a2a`; tema chiaro `#f5f5f6` con superfici bianche |
| Accento | Un solo blu, `#007cf7`; il pulsante principale è chiaro su scuro, non colorato |
| Bordi | Quasi invisibili (bianco al 3,5%): la profondità viene dai toni |
| Testo | Quattro livelli: principale, secondario, attenuato, tenue |
| Grafici | Palette dedicata, positivo `#22ca94`, negativo `#f77179`; hanno candele, sparkline, mappe di calore, Sankey |
| Forme | Raggio di 16 px nei gruppi, schede a pillola |
| Movimento | Numeri che scorrono, transizioni a molla, menu animati |
| Metodo | Ogni valore è un token con nome, con una versione per ciascun tema |

Da prendere: il metodo dei token, la gerarchia per toni, un solo accento. Da non copiare: marchio, icone, codice dei componenti.

## 2.11 Esperienza d'uso (✅ tutta voluta da Luca)

Luca, 2026-12-30: di OpenBot gli è piaciuta tutta l'esperienza, perché è ricco di impostazioni, dà la sensazione di avere il controllo in mano ed è robusto. Tradotto in voci concrete:

### Controllo: tante impostazioni, ma leggibili

| N. | Cosa | In OpenBot | AI Fund | Consiglio |
|---|---|---|---|---|
| U1 | Ogni impostazione dice cosa cambia | Nome breve più una frase sull'effetto («quando è spento, l'agente si ferma dopo la risposta») | frasi spesso tecniche («k·ATR», «budget») | riscriverle tutte dal punto di vista dell'effetto |
| U2 | Valore generale, eccezione per agente | «Gli agenti seguono questi valori, se non li cambi per un agente» | valori generali, pochi per agente | prendi, con «usa il valore generale» |
| U3 | Pagina di ogni agente | Nome, istruzioni, modello, riserve, permessi, memoria, skill, routine, notifiche in un posto solo | modello e prompt | prendi: è il cuore del «mettere le mani» |
| U4 | Tre livelli invece di acceso o spento | Automatico, chiedi prima, spento | approvazione degli ordini | prendi per memorie, skill, aggiornamenti, ordini |
| U5 | Il controllo giusto per il dato | Liste, interruttori, selettori, anteprime | le fonti si scrivono **a mano come testo** («sec, yfinance») | prendi: elenco da riordinare, con stato di ogni fonte |
| U6 | «Prova» accanto alla configurazione | Notifica di prova, prova del server MCP | alcune verifiche dei conti | prendi per ogni connettore e modello |
| U7 | Effetto immediato | Quasi tutto vale dal turno successivo | molte voci chiedono il riavvio del conto | prendi: il riavvio resta un'eccezione dichiarata |
| U8 | Personalizzazione | Tema, caratteri, dimensioni, spaziatura, movimento, suoni, notifiche per tipo | tema chiaro e scuro | prendi le notifiche per tipo; il resto nel redesign |
| U9 | Impostazioni avanzate separate | Le voci comuni prima, «Avanzate» in fondo | tutto allo stesso livello | prendi: tante opzioni, mai tutte insieme |
| U10 | Cerca e collega un'impostazione | Un link apre la voce giusta | manca | prendi: un errore porta alla voce che lo risolve |

I limiti del Risk Gate restano modificabili, sempre con conferma, motivo e storico.

### Robustezza: perché sembra che funzioni sempre

| N. | Cosa | In OpenBot | AI Fund | Consiglio |
|---|---|---|---|---|
| U11 | Nulla va perso con un riavvio | Il DB è l'unica fonte; code e lavori riprendono | stessa regola | tenere e provarla con un riavvio a metà ciclo |
| U12 | Un errore si vede e dice cosa fare | «Non ho potuto leggere i consumi», mai uno zero finto; pulsanti per riprovare | letture fallite dichiarate | aggiungere sempre l'azione successiva |
| U13 | Si vede sempre cosa sta succedendo | Agente al lavoro, passo del piano, lavoro in sottofondo, coda | timeline e stato | prendi: stato vivo in ogni pagina |
| U14 | Fermare, riprendere, riassegnare | Su ogni lavoro | Halt e modifica delle attività in coda | estendere ai cicli in corso |
| U15 | Un guasto resta isolato | Un server MCP rotto dà un avviso, l'agente continua | riserva fra le fonti | prendi |
| U16 | Due modifiche insieme non si cancellano | Se il file è cambiato nel frattempo, avvisa e tiene il testo dell'utente | da verificare | prendi per prompt e skill |
| U17 | Modifiche recuperabili | Versioni di skill e flussi, archivio delle memorie | versioni dei prompt | estendere a skill, connettori e impostazioni |
| U18 | Migrazioni provate sui dati veri | Prove di conservazione, errore e ripresa | migrazioni numerate | prendi |
| U19 | Prove dell'intero percorso | Preferite ai test piccoli, sulle parti critiche: dati, denaro, accessi | prova del cockpit nel browser | prendi, partendo da ordine, riavvio e connettore |
| U20 | Regole controllate da programmi | Struttura e interfaccia verificate a ogni modifica | test sugli standard | prendi |

**Come leggerlo.** AI Fund ha già molte impostazioni: il divario è soprattutto nel modo in cui sono presentate e nel controllo per agente. La ricchezza va tenuta con una regola: ogni opzione ha un valore iniziale sensato, una frase chiara e un effetto reale. Un'opzione che nessuno può provare toglie robustezza invece di aggiungerla.

## 2.12 Cosa lasciare in OpenBot

App mobile e orologio, voce, controllo del computer, browser integrato, WhatsApp, Discord e Slack, CRM, email, tabelle, App Studio, giochi, crediti e pagamenti, squadre con ruoli. Non servono a un fondo gestito da una persona. Le notifiche restano in #31. L'apprezzamento di Luca per OpenBot riguarda l'esperienza, non questi prodotti a parte: se ne vuole qualcuno, lo dice.

---

# Ordine consigliato

1. **Base**: T40 prove, T42 dati non istruzioni, T43 limiti, O49 registro.
2. **Componenti**: O1–O5 connettori, O10–O15 skill, T1–T2 agenti.
3. **Contenuti**: T22–T28 calcoli, T29–T36 dati, T6–T21 skill. Una skill senza i suoi dati e calcoli non serve.
4. **Decisione**: T48 verifiche, T49 dibattito, poi O19–O23 miglioramento automatico.
5. **Prodotto**: O50–O52 installazione, O41 e O43 modelli e costi.
6. **Redesign**, in un'altra chat.

Le voci U1–U20 non sono una fase: sono i requisiti con cui si costruisce ogni pagina e ogni funzione.

Tutto parte dopo la PR #181.

# Domande aperte

1. **Dibattito bull e bear: quando?** Fu tolto il 2026-05-26 su indicazione di Salvatore, perché ridondante. Consiglio: solo prima di un acquisto, un giro, con il PM come giudice e l'obbligo di citare le prove (T40).
2. **Aggiornamento delle skill da GitHub: automatico o con conferma?** Una skill cambia il comportamento di agenti che muovono denaro. Consiglio: il controllo è automatico, l'installazione mostra le differenze e aspetta un clic.
3. **Skill suggerite dal sistema: automatiche o con conferma?** Consiglio: con conferma. Le memorie invece automatiche, visibili e annullabili.
4. **La definizione di connettore** (§2.1) corrisponde a ciò che Luca intende?
