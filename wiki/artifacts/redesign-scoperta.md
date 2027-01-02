---
title: Redesign del cockpit — fase 1, scoperta
type: artifact
tags:
  - frontend
  - design
created: 2026-12-31
updated: 2027-01-02
status: active
related:
  - '[[artifacts/handoff-redesign]]'
  - '[[system/interface/frontend-module]]'
  - '[[system/foundation/decision-log]]'
---

# Redesign del cockpit — fase 1, scoperta

Lavoro di progettazione per [[artifacts/handoff-redesign]] (#75), un livello alla volta: confermati utilizzi, oggetti, pagine e menu, percorsi; aspetto scelto (Ufficio). La tavola con schermate e bozza navigabile è una pagina privata: <https://claude.ai/artifact/Fh8fx7XSrh4uZhaRPGwmCf>.

## Deciso da Luca (2026-12-31)

- AI Fund è **due prodotti in uno**: gestione completa del portafoglio (monitor e aggregatore di informazioni) e ufficio di agenti da seguire.
- **Prima l'organizzazione**: inventario delle informazioni, dove metterle, regole e logiche di UI/UX. L'aspetto e la realizzazione vengono dopo.
- Computer e telefono si progettano entrambi.
- Si usano le skill di design della sua repository `skills`, più Impeccable e anti-slop, installate nell'ambiente cloud del progetto.

- **OpenBot è il metro della qualità, non un elenco di parti da prendere** (dopo aver visto tre schermate): un'esperienza completa per ciò che il prodotto deve fare, solida e curata. Ha un uso e uno stile suoi.
- **Agenti riconoscibili con forme nostre**, semplici e senza faccia: una per ruolo, con un segno per lo stato (lavora, aspetta, bloccato).
- **Si parte dal livello più alto e si scende lentamente.** L'ordine dei passi è delegato al designer.

## Ordine di lavoro proposto

Un livello alla volta, ciascuno confermato da Luca: utilizzi → oggetti → funzioni assegnate agli utilizzi → pagine e menu → percorsi → aspetto. Pagine e menu sono confermati come struttura di partenza per percorsi e aspetto; se i percorsi mostrano un problema, si aggiornano qui.

### Livello 1 — Utilizzi (confermato da Luca, 2026-12-31)

Riscritti sui racconti di Luca del 2026-12-31. Sono situazioni che immagina, non ancora abitudini osservate.

| Utilizzo | Domanda | Dai racconti di Luca |
|---|---|---|
| Stare tranquillo | L'ufficio funziona? | gli agenti lavorano davvero insieme, avvisi accesi e messi al punto giusto, token consumati |
| Sapere come va il denaro | Siamo sopra o sotto? | metriche di portafoglio, quanto ha senso prelevare |
| Farsi aggiornare | Cosa sta succedendo? | chiederlo all'Assistant, briefing delle notizie |
| Seguire un filo | Questa cosa è servita? Come? | notizia → usata o no → da chi → conversazione con il Portfolio Manager |
| Migliorare l'ufficio | Come può lavorare meglio? | skill nuove o unite a una simile tramite il Bridge, provider nuovi, vedere come il sistema impara |
| Intervenire | Devo fermare qualcosa? | non citato da Luca; resta per sicurezza (Halt, limiti superati) |

Conseguenze:

- Al centro va una sola risposta, «tutto bene?», con due metà: ufficio e denaro.
- Il prodotto si percorre seguendo i collegamenti fra le cose, non saltando da una pagina all'altra.
- L'Assistant è raggiungibile ovunque e sa cosa si sta guardando.

Da valutare al livello 3, perché toccano decisioni prese o funzioni mancanti: unire due skill tramite il Bridge (idea nuova, vicina a #80, #81 e #184); vedere come il sistema impara (#184 è dopo l'MVP, che registra solo segnali e risultati); quanto prelevare (nel codice non risultano versamenti e prelievi).

### Livello 2 — Oggetti e collegamenti (famiglie e ordine confermati da Luca, 2026-12-31)

Mappa cliccabile, pagina privata: <https://claude.ai/artifact/GjkM662Lh3TBa3ubbwsCrq>.

Richiesta di Luca: il prodotto deve mostrare ordine e coerenza, anche nell'ordine delle funzioni; vanno seguiti anche gli aggiornamenti dei system prompt, non solo le skill.

- **Cinque famiglie, sempre in quest'ordine**: Denaro (Portfolio, Position, Order, Limit), Mercato (Ticker, Watchlist, News, Event, Data), Ragionamento (Dossier, Analysis, Decision, Lesson), Ufficio (Agent, Thread, Task, Alert, Question), Strumenti (Skill, Instructions, Model, Source, Broker, Runtime, Change).
- **Una sola struttura per ogni oggetto**, sei domande nello stesso punto: cos'è, come sta, perché, a cosa è collegato, cosa è successo, cosa posso fare. Cambia il disegno, non la struttura.
- **Change** è un oggetto: una modifica a istruzioni, skill, modelli, fonti, avvisi o limiti, con autore, motivo ed effetto.

Collegamenti letti nello schema del ramo TypeScript (PR #181), non provati con dati reali:

| Filo | Nei dati |
|---|---|
| Notizia → analisi → decisione → ordine → posizione → lezione | c'è tutto (`news_usage`, `proposals.cycle_id`, `orders.proposal_id`, `trades.entry_order_id`, `trade_reviews`) |
| Analisi → versione del dossier | solo per titolo e orario |
| Avviso → attività → analisi | solo per titolo e orario |
| Costo → analisi | manca: `llm_calls` non ha il ciclo (#185) |
| Versione delle istruzioni → analisi → decisioni | manca: le versioni esistono (`prompt_versions`), ma l'analisi non registra quale ha usato |
| Skill → agente → modifica | manca (#80, #81) |

Dietro «tutto bene?»: per l'ufficio, collaborazione, avvisi, freschezza dei dati, spesa, modifiche e loro effetto, tenuta del sistema; per il denaro, rendimento, protezione con stop attivi, limiti, allineamento con il broker, qualità delle decisioni, denaro prelevabile. L'effetto di una modifica va mostrato con prudenza: pochi trade non provano nulla.

**Lo stesso tavolo (deciso da Luca).** Utente e agenti lavorano sulle stesse cose, a partire dalla watchlist. Il cockpit non serve solo a guardare: l'utente vi prende piccole decisioni, dà indicazioni e capisce. Si vede sempre chi ha fatto cosa.

Proposto, da confermare:

- Tre pesi per le azioni dell'utente. **Piccole scelte**: immediate e annullabili (watchlist, note, disegni). **Indicazioni**: vanno all'ufficio e mostrano chi se ne occupa e l'esito. **Denaro e regole**: prima le conseguenze, poi la conferma, con il motivo.
- Ciò che mette l'utente non sparisce. Oggi un agente può togliere dalla watchlist un titolo aggiunto da lui (`removeFromWatchlist` protegge solo i titoli in portafoglio), e aggiungerlo di nuovo sostituisce motivo e autore (`addWatchlist`, `ON CONFLICT`). Proposta: i motivi convivono; un agente toglie solo il proprio.
- Ogni indicazione riceve una risposta: ricevuta, in lavorazione, esito. Oggi aggiungere un titolo non avvia un'analisi e non torna un esito. È lo specchio delle domande degli agenti (#190).

Da sistemare con #189: `GLOSSARY.md` dice di evitare la parola «thread», che ora è quella scelta.

### Livello 3 — Funzioni e loro casa (da confermare)

Elenco filtrabile per utilizzo e priorità, pagina privata: <https://claude.ai/artifact/DpLkmYUj3ib19VFudZSFbS>.

**Una casa sola, tante porte (deciso da Luca).** Ogni cosa vive in un posto solo, richiamabile da più punti: si apre sempre la stessa pagina. Nel codice la vista di una cosa è scritta una volta sola. Conseguenze: ogni oggetto ha un indirizzo proprio; cambia lo spazio (pannello, foglio, pagina), non il contenuto; tornando indietro si ritrova il punto di partenza.

Stato nel ramo TypeScript (PR #181):

| Cosa | Regola | Perché |
|---|---|---|
| Assistant | rispettata | `AssistantView` è uno solo, usato come pagina, pannello e foglio |
| Ticker, Agent | rispettata | hanno un indirizzo proprio |
| Thread | a metà | scritto una volta, ma dentro `agent-detail.tsx` e senza indirizzo |
| Analysis, Decision, Order, News | a metà | si vedono dentro altre pagine, senza indirizzo |
| Limit | non rispettata | `EditLimits` in `portfolio.tsx` e `RiskGateSection` in `settings/risk.tsx` cambiano gli stessi limiti |
| Provider e modelli | non rispettata | configurati dentro ogni conto; pagina unica già decisa (#185) |

Priorità proposte: «Prima» se senza quella funzione uno dei sei utilizzi si interrompe a metà; «Poi»; «Dopo l'MVP» per ciò che Luca ha già rimandato.

### Livello 4 — Pagine e menu (confermato da Luca, 2027-01-02)

Bozza navigabile senza stile, pagina privata: <https://claude.ai/artifact/Ks1XiyyqyVtL2egkrrTd2R>.

Deciso da Luca:

- **Il dibattito sta nei thread, e basta.** È fatto dei messaggi che Bull e Bear si scambiano con lo strumento di messaggistica: nessuna pagina o vista dedicata.
- **Due riferimenti.** Per la parte agentica, il meccanismo e le pagine di OpenBot (principi, non grafica né codice). Per la parte finanziaria, piattaforme professionali come Interactive Brokers e Robinhood; Bloomberg probabilmente no.
- **I mercati sono separati dal fondo** (commenti alla bozza, 2027-01-02): un terminale per navigare tutte le informazioni disponibili su mercati, strumenti e notizie, non solo i titoli del fondo.
- **Runtime, provider e modelli sono tre cose**: i runtime sono proprietari oppure open source; in quelli open source si scelgono provider e modello, come in OpenBot.
- **La pagina Data comprende i server MCP**, oltre ai vendor con adapter e ai broker che danno anche dati. Cambia quanto scritto in #185 («senza pagina per ora»).
- **Gli avvisi sono di tipi molto diversi**, con inneschi diversi.
- **I bilanci si vedono e si scaricano** (2027-01-02), non solo come metriche.
- **Tutto ciò che sta in Setup si apre per intero**: una skill con tutti i file e le istruzioni, e allo stesso modo runtime, provider, fonti, broker e sistema.
- **Ordine e decisione mostrano il piano di uscita** (2027-01-02): stop, target, trailing e ogni altra caratteristica.
- **Gli script delle skill possono produrre risultati strutturati**, per esempio un DCF.
- **Un agente può analizzare i bilanci quando lo ritiene opportuno.**
- **Miglioramento automatico, skill generate dal sistema e memorie devono vedersi nel cockpit.**
- **Il difetto da correggere**: la versione attuale dà un'impressione di disordine, e cose diverse sembrano tutte uguali.

Compreso nella bozza confermata:

- Menu: Today; Markets (All markets, Watchlist, News, Calendar); Fund (Portfolio, Orders, Risk); Office (Agents, Activity, Alerts, Learning); Setup. Sul telefono: Today, Markets, Fund, Office, Ask; Setup in alto.
- Ogni famiglia ha una forma propria: Denaro è una tabella, Mercato un grafico, Ragionamento un documento, Ufficio una conversazione, Strumenti un elenco di interruttori.
- **All markets** è il terminale: una ricerca sola e categorie (azioni, settori, economia, tassi, valute…). Una categoria senza fonte lo dice e porta a Setup.
- Ogni titolo ha la stessa pagina, in portafoglio o no: grafico, posizione, prossimi eventi, poi schede (tesi, bilanci, analisti, dirigenti, notizie, conversazioni).
- «Ask about NVDA» apre l'Assistant con il titolo allegato; si può scegliere di scrivere al Ticker Agent.
- Today elenca tutto ciò che è successo, fino alla creazione del fondo; una riga segna l'ultima visita.
- Un avviso ha due metà: cosa succede e chi deve agire. Gli avvisi stanno in Office, e i prossimi compaiono sulla pagina del titolo.
- Il piano di uscita completo sta nell'ordine, dopo l'acquisto nella posizione; la decisione lo riassume.
- Il risultato strutturato di uno script ha una casa sulla pagina del titolo (scheda Valuation), con skill, versione e dati usati; il thread mostra che lo script è stato eseguito e porta lì.
- Learning, in Office: revisioni (comprese quelle che non cambiano nulla), memorie, risultati. Skill divise in Downloaded, Learned, Yours. La memoria di un agente si legge nella sua pagina; ciò che l'ufficio sa di un titolo sta nel dossier. Il meccanismo resta dopo l'MVP (#184).
- Aprendo un agente si arriva alla sua conversazione; le impostazioni sono un pulsante.
- «Runtime» in Setup è il programma che fa girare un agente; il motore di AI Fund si chiama «System». Da allineare con `GLOSSARY.md`, dove Runtime è il motore.
- Pagina per ciò che si legge a lungo (titolo, thread, analisi); pannello per ciò che si controlla e si chiude (ordine, decisione, notizia, domanda, modifica).
- Nel thread si vedono insieme messaggi e chiamate agli strumenti, compreso «messaggio inviato a…». Oggi sono in due schede separate di `agent-detail.tsx`, anche se `send_message` esiste già.

Cosa c'è oggi (ramo TypeScript, PR #181):

- Il motore raccoglie 12 tipi di dati (`data/routes.ts`), ma il cockpit ha una lettura solo per prezzi, notizie e i due calendari. Bilanci, indicatori, giudizi degli analisti, acquisti dei dirigenti, serie macro, cambi e settori arrivano solo agli agenti.
- Opzioni, cripto, obbligazioni e futures non hanno una fonte.
- Dei bilanci il motore tiene solo le righe scelte in `data/vendors/sec-statements.ts`, senza il documento originale. Non esiste un'esportazione. Proposta nella bozza: Excel e CSV dei numeri, e il documento originale (10-Q, 10-K) preso dalla SEC.
- Le skill non esistono ancora nel programma. Proposta nella bozza: ogni file leggibile, chi la usa, provenienza, versioni, e differenze mostrate prima di accettare un aggiornamento.
- Gli avvisi esistenti sono quattro: prezzo, utili, calendario macro, shock di mercato. Hanno regole generali, non si creano uno per uno.
- L'ultima visita ha già un posto (`last_seen_ts`), ma si aggiorna solo premendo «Mark read».
- L'unico runtime è Pi.
- Durante l'Halt l'ufficio non avvia lavori nuovi e sono bloccate anche le vendite manuali. La finestra di conferma dice invece che gli agenti continuano ad analizzare, e non dice che gli ordini aperti vengono annullati.
- Approve invia l'ordine con un clic dalla lista: mostra prezzo, stop e rischio, non il costo né i limiti.
- La modalità di partenza è `auto`: gli ordini partono senza conferma.
- L'ordine di acquisto parte con stop e target già presso il broker, validi fino a cancellazione. Il trailing stop esiste (`execution/trailing.ts`): parte a 1,5 ATR sopra l'ingresso, porta lo stop al prezzo d'ingresso, poi segue il massimo a 1 ATR. Il cockpit non lo mostra.
- Il Fundamental legge già righe chiave dei bilanci (3 anni e 5 trimestri, strumento `financials`), non il documento completo.
- Gli script delle skill non si possono eseguire: serve un ambiente isolato, ancora da progettare.

## Proposto, da confermare

Regole di organizzazione proposte:

1. Ogni cosa ha una sola casa; altrove c'è un riassunto che ci porta.
2. Tre profondità: riga, pannello laterale (foglio dal basso su telefono), pagina.
3. Situazione, evento e richiesta sono distinti; solo le richieste chiedono una risposta, in cima a Today.
4. Prima le eccezioni.
5. Il denaro ha un solo rito: cosa, quanto, rischio prima e dopo, se si può annullare; il pulsante ripete l'azione.
6. Ogni numero porta al suo perché, con fonte e ora.
7. Impostazioni tutte in Setup, con valori sensati ed eccezioni per agente.
8. Stesso prodotto, due composizioni: su telefono capire, decidere, fermare; su computer indagare, confrontare, configurare.

L'inventario nella tavola comprende le funzioni nuove della #75 e del catalogo; quelle rimandate a dopo l'MVP hanno spazio ma non sono disegnate.

### Livello 5 — Percorsi (confermati)

Luca conferma l'elenco di dieci e chiede di farli tutti, partendo dall'ordine (2027-01-02): ordine da confermare; Halt e ripresa; qualcosa si rompe; la mattina; una sua idea; primo avvio; «perché l'avete fatto?»; una posizione si chiude; aggiungere una skill; curiosità sui mercati. Ognuno ha i passi normali e le deviazioni quando qualcosa va storto.

Regole proposte che emergono dai percorsi:

- Il pulsante che impegna denaro ripete azione e cifra; non si approva dalla notifica.
- Il silenzio non compra: l'ordine senza risposta scade e lo si dice prima.
- Esito sconosciuto al broker: si dichiara «non lo sappiamo ancora», mai «riprova».
- Halt elenca gli ordini che annulla, vendite comprese, e ciò che resta attivo; la ripresa racconta cosa è cambiato.
- **Deciso da Luca**: l'Halt ferma tutto ciò che è automatico; il cockpit resta pienamente utilizzabile e ogni azione manuale è possibile, acquisti compresi. Confermato: l'Halt annulla solo gli ordini dell'ufficio, non quelli di Luca (sostituisce la scelta del 2026-12-22). Conseguenze proposte: il trailing stop si ferma e lo stop resta al suo prezzo; la lettura del broker continua; alla ripresa l'ufficio parte dalle azioni fatte da Luca.
- **Deciso da Luca**: con denaro vero nessuna conferma obbligatoria dei primi ordini; si presuppone che l'utente abbia già provato il conto di prova e si fidi.
- **Richiesto da Luca**: un solo modulo per creare, modificare e annullare gli ordini, usato anche durante l'Halt. Proposta: pannello unico per comprare, vendere, cambiare stop e target, modificare o annullare un ordine in attesa. **Deciso da Luca**: una sola scheda per tutti gli ordini, con elementi che compaiono o meno secondo lo stato; anche un ordine finito apre la scheda completa. Disegno: stato, titolo, una frase, righe sempre nello stesso ordine, pulsanti, «What happened»; creando o modificando, le stesse righe diventano campi. L'elenco resta diviso in Waiting e Finished.
- **Richiesto da Luca**: garanzia che il cockpit mostri ciò che c'è davvero dal broker, anche dopo uno spegnimento o un errore (sotto).
- **Deciso da Luca**: gli acquisti si fermano se i prezzi sono vecchi o se i conti con il broker non tornano senza spiegazione. Proposta: vale anche per gli acquisti manuali; vendere resta possibile.
- Ogni guasto dice prima se il denaro è protetto, poi cosa funziona, rallenta o è fermo.
- Una correzione di Luca vale solo questa volta, da ora in poi (nota), oppure è una regola (limite).
- Scelta e risultato si giudicano separatamente.

#### Corrispondenza con il broker

Resta valida la decisione del 2026-06-04: il broker è la fonte di verità, il database si corregge da solo e registra la differenza ([[system/modules/data-layer]]).

Già nel motore (ramo TypeScript): aggiornamenti in diretta del broker; rilettura completa all'avvio, dopo una riconnessione, ogni 15 secondi a mercato aperto e ogni minuto a mercato chiuso; codice unico per ordine; stop confrontati ogni 5 minuti.

Mancano, e Luca vuole che siano gestiti in modo elegante:

1. Se vendi a mano sul sito del broker solo una parte di una posizione, la quantità mostrata non si corregge.
2. Un ordine creato a mano sul sito del broker non compare tra gli ordini.
3. L'indicatore «live» misura il collegamento tra cockpit e programma, non l'ultima lettura riuscita dal broker.
4. Durante l'Halt lo scheduler si ferma del tutto: si fermano anche la rilettura periodica e i nuovi tentativi di annullare gli ordini, e sono bloccati gli ordini manuali. Contrasta con la decisione di Luca sull'Halt.

Alternative valutate: solo diretta (perde ciò che accade a programma spento); solo rilettura (in ritardo di qualche secondo); cockpit che legge direttamente il broker (niente storia né motivi, e si ferma col broker); diretta più rilettura più confronto visibile. **Proposta**: l'ultima, completando i quattro punti. Il confronto si legge in Orders e in Setup; con una differenza non spiegata gli acquisti si fermano.

### Livello 6 — Aspetto (scelto: Ufficio)

Luca conferma la scheda dell'ordine e passa all'aspetto (2027-01-02). Tre direzioni sulle stesse quattro schermate (Today, conversazione, titolo, ordine), in chiaro e scuro, computer e telefono:

- **Strumento**: griglia densa di pannelli, un solo colore (blu) per posizione attuale e cose da confermare. Forte su mercati e portafoglio, fredda sugli agenti.
- **Ufficio**: agenti protagonisti, con forma, colore e occhi aperti o chiusi secondo lo stato. Forte sulla vita dell'ufficio, meno densa.
- **Certificato**: un inchiostro verde e la rosetta dei titoli azionari stampati. Calma e riconoscibile, debole su tabelle grandi.

Luca sceglie **Ufficio** (2027-01-02) e precisa come trattare i dati finanziari: non tabelle più fitte, ma **più tabelle e più soluzioni grafiche, con numeri più densi ed espandibili in sotto elementi**.

Prima applicazione, in bozza da confermare:

- **Portfolio**: andamento contro l'indice, origine del guadagno, dove sono i soldi (per titolo o settore), perdita se scattano tutti gli stop; ogni posizione si apre in protezione, acquisti e vendite, motivo.
- **Markets**: mappa dei settori; settori che si aprono in industrie e poi titoli; indici e dati economici che si aprono in andamento e componenti; curva dei tassi.
- I colori vivaci appartengono solo agli agenti; verde e rosso solo a guadagni, perdite e variazioni, sempre con il segno.

### Design system (confermato)

- **Colori per ruolo** (richiesta di Luca, 2027-01-02): nel codice ogni colore ha un ruolo e un valore, per il tema chiaro e per lo scuro; i componenti usano solo il ruolo, mai il valore. Ruoli: `background`, `card`, `muted`, `border`, `foreground`, `muted-foreground`, `primary`, `primary-foreground`, `gain`, `loss`, `attention`, `attention-foreground`; a parte i nove colori degli agenti. Palette scelta da Luca: **Neutro** (grigi, colore vivo solo agli agenti); resta modificabile per altre prove.
- **Quantità di dati caso per caso** (Luca): dipende dal compito della pagina. Decidere: poche cose grandi; controllare: una riga per cosa, che si apre; esplorare: molte righe vicine.
- Confermati: caratteri Gabarito e Figtree; nove agenti riconoscibili per forma e nome oltre che per colore, con lo stato negli occhi e a parole; giallo solo per «aspetta te»; un solo pulsante pieno per schermata; Halt non rosso; un tipo di grafico per ogni tipo di domanda.

### Schermate (fase 6, prima bozza accettata, seconda da rivedere)

Tutte le pagine con il design system, in chiaro e scuro, su computer e telefono, in otto situazioni: tutto funziona, primo giorno vuoto, caricamento, qualcosa non risponde, tanti dati, Halt, conti diversi dal broker, programma spento. Regole proposte:

- In caricamento la pagina tiene la sua forma e non mostra numeri; un dato vecchio porta sempre la sua ora.
- L'avviso dice cosa manca, da quando, cosa resta protetto e cosa si può fare. A prezzi vecchi o conti diversi si può vendere, non comprare; se il broker non risponde, o il programma è spento, nessun ordine parte.
- Con una differenza non spiegata, il pannello mette i numeri di AI Fund e del broker uno accanto all'altro e chiede cos'è successo.

Chiesto da Luca nei commenti (2027-01-02):

- **Conversazioni:** i messaggi dell'agente aperto sono una chat; quelli degli altri agenti sono blocchi apribili, riconoscibili come messaggi; gli strumenti sono righe sottili che si aprono e mostrano cosa è stato letto o eseguito, come in Claude Code e Codex.
- **Percentuali:** ogni valore assoluto è accompagnato dalla percentuale, che viene prima.
- **Needs you è sempre un elenco**, dal più urgente, anche con una voce sola.
- **Collegamenti coerenti:** ogni nome porta alla sua pagina. Indici, settori e serie di dati hanno quindi una pagina propria.
- **Pagina del titolo completa**, non ridotta come nella prova dell'aspetto.
- **Skill:** si caricano anche da file; l'ufficio ne crea e aggiorna da solo quando serve.
- **Giudizio sulle decisioni:** Luca chiede perché tocchi all'utente. Proposta: giudica l'ufficio, con quattro controlli uguali per tutte; l'utente può solo aggiungere una nota.

Proposte nella seconda versione: la freccia apre la riga e il nome apre la pagina; percorso in alto; ricerca unica con il tasto `/`; menu con tre puntini sulle righe dei titoli; viste degli agenti e storia nella pagina del titolo; periodo unico per Portfolio; quantità di un ordine come parte del fondo o della posizione; un acquisto manuale oltre il limite di rischio non parte.

Dati da aggiungere al motore per queste schermate (verifica sul ramo TypeScript, 2027-01-02). Ci sono: andamento dei settori, settore e industria di ogni titolo, inflazione, disoccupazione, PIL, tassi a 3 mesi, 2, 10 e 30 anni. Mancano: tasso a 5 anni, vendite al dettaglio, componenti di inflazione, lavoro e PIL, andamento delle industrie, peso dei settori, titoli in rialzo e in ribasso, somma prelevabile, stima del fondo se il mercato o un settore scende. Da verificare: titoli in rialzo e in ribasso dentro ogni indice, vendite allo scoperto, cambi di opinione degli analisti. Senza questi, la riga corrispondente non si apre o non compare.

## Problemi trovati

Provati nella demo con dati sintetici, a 1440 e 390 pixel, e ripetuti sul ramo TypeScript (PR #181, commit `ef696d54`): ci sono ancora tutti. I primi quattro toccano il denaro. Proposta: correggerli subito dopo l'unione della PR #181, perché riscrive gli stessi file, senza aspettare il redesign.

1. Decisions su telefono: «Approve order #302» ha 2 pixel dei 135 necessari, accanto a un Confirm che funziona.
2. Confirm approva l'ordine con un clic, senza mostrare quantità né prezzo. AVGO occupa tre righe per una sola decisione.
3. La finestra di Halt parla solo di nuovi ordini, ma il comando annulla tutti quelli in corso, vendite comprese; stop e target delle posizioni restano.
4. Risk gate nella pagina del titolo: la parola viene da `risk.verdict`, il colore da `guardrails`; si può leggere «approved» in rosso con un limite superato.
5. Pagina del titolo su telefono: contenuto largo 674 pixel su 390.
6. L'avviso sul limite di settore è oltre il primo schermo della Home su telefono; Home, menu e campanella contano 5, 4 e 2.
7. Gli stessi limiti di rischio si modificano sia in Portfolio sia in Settings; il rischio aperto non ha una soglia.
8. NVDA mostra due variazioni diverse, oraria e giornaliera, senza dirlo.
9. In Decisions 23 controlli su 28 sono più bassi di 44 pixel.
10. Nel codice non risultano versamenti, prelievi, dividendi e tasse: un versamento apparirebbe come un guadagno.

Revisione fatta in un solo passaggio, senza un secondo revisore indipendente. Il controllo automatico di Impeccable non ha segnalato nulla.

## Domande aperte per Luca

1. Un agente può togliere dalla watchlist un titolo aggiunto da lui, o solo dire che non è d'accordo?
2. Confermare che al centro va il resoconto. Il fondo decide da solo: `approval_mode` parte da «auto» e si chiede all'utente solo se cambia quell'impostazione (decisione del 2026-12-30, #177). Quindi Today racconta cosa è successo; in cima a Today ci sono limiti superati, domande degli agenti (#190) e, in modalità manuale, gli ordini.
3. Scrivere direttamente agli agenti o solo tramite l'Assistant? Proposta: un solo punto in cui scrivere, con il destinatario sempre visibile.
4. Cosa vuol dire «completo» per il portafoglio? Proposta: partire da versamenti e prelievi.
