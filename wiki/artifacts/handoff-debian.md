---
title: Handoff — continuare AI Fund sulla macchina Debian
type: artifact
tags:
  - trading-agent
  - roadmap
created: 2026-12-23T00:00:00.000Z
updated: 2026-12-23T00:00:00.000Z
status: active
related:
  - "[[artifacts/project-board]]"
  - "[[system/foundation/decision-log]]"
  - "[[_meta/hot-cache]]"
confidence: high
priority: high
---

# Handoff — continuare AI Fund sulla macchina Debian

> Per la sessione di Claude Code che riparte su Debian, dove AI Fund gira da giorni con dati e conti già configurati. Leggere tutto prima di toccare qualcosa. I fatti sono aggiornati al 2026-12-23: verificare lo stato attuale su GitHub.

## 1. Cosa ha chiesto Luca

1. Riprendere **tutte** le issue aperte, dividerle in sotto-chat, portarle a compimento, chiuderle e aggiornare `main`.
2. Usare i commenti del suo audit manuale (fatto, PR #92; risposte in `wiki/artifacts/audit-codice/`).
3. Tutto ciò che non è frontend: Python semplice e breve, leggibile da un principiante (skill Ponytail).
4. Finita la prima ondata, continuare qui con le ondate successive, usando i dati raccolti e gli account configurati per le prove.

## 2. Come lavorare con Luca

- Rispondere in italiano, chiaro, senza gergo non spiegato. Repository tutto in inglese, tranne `wiki/`.
- **Se serve una sua scelta o un dubbio è suo, fermarsi e parlarne.** Vale per ogni chat.
- Una sessione coordina: divide il lavoro, legge ogni diff, controlla la CI, unisce una PR alla volta. Luca ha autorizzato a unire le PR nate da questa richiesta. Le altre le unisce lui.
- Sotto-chat con Opus 5.6, impegno basso; al massimo 3–4 insieme, per non esaurire il limite di utilizzo.
- Regole del repository: `AGENTS.md`, `docs/code-standards.md`, `docs/architecture.md`. Un difetto si corregge partendo da un test che fallisce.
- Non unire quando un controllo è rosso, e non rilanciarlo sperando che passi: prima si cerca la causa.
- Agenti esterni in sola lettura; ogni scrittura futura va prima proposta a Luca.
- **Niente codice che distingua conto di prova e conto reale**, e nessun accenno nei prompt degli agenti.
- `raw/` e le fonti private restano solo in locale: mai su GitHub, che è pubblico. Lo stesso per chiavi, database e nomi dei conti.

## 3. Prima di tutto: le posizioni aperte sono protette?

Le versioni vecchie inviavano gli ordini con validità di un giorno: stop e target potrebbero essere scaduti. **Prima di aggiornare**, controllare su Alpaca che ogni posizione aperta abbia uno stop attivo. Se manca, dirlo subito a Luca: decide lui se rimetterlo o chiudere.

Controllare anche quale indirizzo del broker usa ogni conto, perché le prove qui sotto inviano ordini veri a quel conto. **Nessuna prova con ordini senza il suo via libera.**

## 4. Aggiornare

Seguire `docs/deployment.md`, «Update and go back». In breve:

1. Copiare fuori dal volume l'ultimo backup e annotare la versione attuale (`git rev-parse HEAD`). Se la versione è troppo vecchia per avere `/data/backups`, fermare il motore e copiare l'intera `/data`. La copia contiene le chiavi: tenerla privata.
2. `docker compose version`: serve 2.24 o successiva.
3. Se OmniRoute gira in Docker, aggiungere al `.env` `COMPOSE_FILE=compose.yaml:compose.omniroute.yaml`.
4. Cercare i nomi vecchi in `.env`, systemd, cron e profili della shell: `TRADING_AGENT_` diventa `AI_FUND_`, il comando `trading-agent` diventa `ai-fund`. Il file `trading-agent.db` e il volume `trading-agent-data` tengono il loro nome: non rinominarli.
5. `git pull && docker compose up -d --build --wait`

Fuori da Docker servono Node 22.19 o successivo e `npm ci --ignore-scripts --prefix agents/pi`.

**Cosa cambia da solo con l'aggiornamento:**

- Gli agenti ora leggono davvero i loro prompt: si comporteranno in modo diverso.
- Un embargo sugli utili salvato con valore 2 ora blocca davvero gli acquisti; con 0 è spento. Se è attivo e la fonte degli utili non risponde, blocca ogni acquisto.
- Le barre vecchie a 1 minuto (oltre una settimana) e a 5/15 minuti (oltre 58 giorni) vengono eliminate.
- Se il sistema era già in Halt, premere Halt di nuovo per annullare anche gli ordini in corso.
- I trade già aperti non hanno il trailing stop. Se manca lo stop, arriva un avviso nella inbox.

## 5. Controlli dopo l'aggiornamento (senza ordini)

Il container non ha il comando `sqlite3`. Questa funzione legge tutti i database dei conti, in sola lettura:

```bash
q() { docker compose exec -T engine uv run --no-sync python -c '
import glob, sqlite3, sys
for path in glob.glob("/data/accounts/*/office.db") + glob.glob("/data/trading-agent.db"):
    print("==", path)
    for row in sqlite3.connect(f"file:{path}?mode=ro", uri=True).execute(sys.argv[1]):
        print(row)
' "$1"; }
```

| Controllo | Comando | Atteso |
|---|---|---|
| Migrazioni | `q "SELECT MAX(version) FROM schema_version"` | 18 o più |
| Cicli interrotti dopo un ordine | `q "SELECT id, ticker, opened_ts FROM cycles WHERE outcome='interrupted' ORDER BY id DESC LIMIT 20"` | Un difetto corretto in #150 li causava; anche i riavvii danno questo esito |
| Posizioni senza stop | `q "SELECT ts, text FROM inbox WHERE kind='position_without_stop' ORDER BY id DESC LIMIT 10"` | Nessuna riga; se ce ne sono, confrontare con Alpaca |
| Attività fallite | `q "SELECT id, chat, source, when_ts, reason FROM scheduled_tasks WHERE status='failed'"` | Non ripartono da sole: mostrarle a Luca |
| Prompt modificati a mano | `q "SELECT agent, version FROM prompt_versions p WHERE version=(SELECT MAX(version) FROM prompt_versions WHERE agent=p.agent) AND (text LIKE '%write_lesson%' OR text LIKE '%call_subagent%' OR text LIKE '%Paper/Live%')"` | Nessuna riga; altrimenti correggere dal cockpit |
| Orari delle barre a 1h | `q "SELECT DISTINCT substr(ts,12,5) FROM prices_ohlcv WHERE symbol='AAPL' AND interval='1h' ORDER BY 1"` | 14:30–20:30 d'inverno, 13:30 d'estate; mai 09:30 |
| Barre doppie | `q "SELECT symbol, interval, COUNT(*), COUNT(DISTINCT ts) FROM prices_ohlcv GROUP BY 1, 2"` | I due conteggi uguali |
| Fonti delle notizie | `q "SELECT name, status, last_error, last_fetch_ts FROM news_sources"` | `ok` e recenti |
| Calendario economico | `q "SELECT event_ts, event_name FROM econ_calendar WHERE event_name LIKE '%CPI%' ORDER BY 1"` | CPI USA alle 13:30 UTC d'inverno |
| Scossoni di mercato | `q "SELECT ts, text FROM inbox WHERE text LIKE 'Market shock check%'"` | Nessuna riga in un giorno normale |

Poi:

- **Vendor veri:** `uv sync --locked && uv run pytest -m integration tests/integration/test_data_vendors.py -q -s`. Nei bilanci di AAPL `capital_expenditure` deve essere negativo. L'impostazione `data.vendor.fundamentals` deve essere `sec`.
- **Accesso (#13):** `tailscale serve --bg 3000`, aprire dal telefono: deve chiedere la password e permettere di cambiare un'impostazione. Poi OmniRoute senza chiave deve rispondere 401:
  `curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:20128/v1/chat/completions -H 'Content-Type: application/json' -d '{}'`. Se passano entrambi, #13 si chiude.
- **Permessi:** `docker compose exec -T engine stat -c '%a' /data/control.db` dà 600.
- **Pi:** i controlli di `docs/adr/0010-pi-agent-harness.md`, «Checks on a real installation»; `npm audit signatures --prefix agents/pi`.
- **Backup:** scegliere con Luca `AI_FUND_BACKUP_DIR` (altro disco, non sincronizzato) e provare il ripristino su una copia (`docs/storage-verification.md`).
- **Agenti esterni:** Claude Code e Codex reali, comandi in `docs/external-agents.md`.
- **Cockpit:** Settings › Runtime health; mappa in fondo a Strumento › Analysis; pannelli di Markets ridimensionati e ricaricati; motore fermo → «Runtime unreachable», non la richiesta di password; «Assign task» aperto appena caricata la pagina → la finestra resta aperta; Portfolio › Performance › Closed trades → filtri, e «Reviews» per scrivere e correggere una valutazione, che la prossima analisi dello strumento deve citare con firma e data. Se i conti sono almeno due: sceglierne un altro dal menu laterale → cambiano nome e dati; riavviarlo da Settings › Accounts mentre si cambia pagina → il cockpit resta su quel conto.

## 6. Prove con ordini (solo con il via libera di Luca)

Nessuna di queste è mai stata fatta su un conto Alpaca: finora solo test con un broker finto.

1. **GTC:** un acquisto eseguito ha stop e target GTC; il giorno dopo sono ancora attivi e la inbox non segnala nulla. Un avviso con lo stop presente significa che lo leggiamo male.
2. **Trailing:** un trade nuovo salito di oltre 1,5 ATR ha lo stop almeno al prezzo di acquisto, uguale su Alpaca e nel cockpit; nessun evento `modify_stop_failed`.
3. **Due vendite del Portfolio Manager di seguito**, a prezzi diversi, sulla stessa posizione: la prima diventa `superseded`, lo stop resta; quando la seconda si esegue il trade si chiude al prezzo giusto.
4. **Chiusura parziale a mano:** lo stop rimasto copre le azioni rimaste.
5. **Halt** con un acquisto in corso, una vendita del Portfolio Manager e una chiusura manuale con limite; riavvio durante l'Halt; Resume. Dopo la chiusura manuale annullata la posizione resta **senza stop**: rimetterlo.
6. **Approvazione manuale:** Settings › Accounts, «You approve every order», riavvio del conto; l'ordine seguente aspetta.
7. **Valutazione dei trade (#25):** dopo la chiusura di un trade compare la sua riga in `trade_reviews`.
8. **Collaudo completo (#22)** e distacco della rete (`docs/research/alerts-and-atr-calibration.md`).

Da scoprire: se Alpaca annulla gli ordini GTC dopo circa 90 giorni.

## 7. Taratura dei `k` (#21)

Dalla cartella del repository, fuori da Docker: `uv sync --locked`, poi raccogliere le barre con il comando al passo 2 di `docs/research/alerts-and-atr-calibration.md` (mai provato con Yahoo vero), controllare che le sedute inizino alle 14:30 UTC, infine:

```bash
uv run python scripts/calibrate_atr.py var/bars-1h.json | tee var/calibration.txt
```

Portare il resoconto a Luca. «Keep the current values» è un risultato valido. **Non applicare i valori da soli:** sono multipli dell'ATR a 1h, mentre le bozze usano quello giornaliero. Una sola PR cambia entrambi, dopo la sua scelta.

Subito dopo si costruisce l'**avviso per un acquisto rimandato**, già approvato:

- Quando il Portfolio Manager rimanda un acquisto, salvare sulla proposta il prezzo di ingresso della bozza (nuova colonna `proposals.proposed_entry`; prima migrazione libera: 019, da ricontrollare).
- Solo i rinvii decisi da lui (`tools/drafting.py` `decide_proposal`, `workflows/cycle_decisions.py` `_record_direct_decision`), non i blocchi del Risk Gate.
- `PriceAlertJob._levels_for` in `runtime/alert_jobs.py` lo tratta come un livello in più: stesso avviso, stessa distanza (`level_distance_d` × ATR), stessa pausa. Si spegne con una proposta più nuova o un trade aperto.
- Test: vicino → un avviso; lontano, vendita, blocco del Risk Gate → nessuno; proposta più nuova o trade aperto → spento; la pausa regge al riavvio; bozza illeggibile → nessun livello e nessun errore.

## 8. Stato delle issue

**Prima ondata: fatta**, vedi hot-cache e decision-log. Restano aperte:

| Gruppo | Issue | Cosa manca |
|---|---|---|
| Solo prove su Debian | #13, #18, #22, #27, #78, #85 | Sezioni 5 e 6. #27 chiede anche l'OK di Luca su `docs/data-acquisition.md` e `docs/data-matrix.md`. Per #85 provare la PR #93 con i passi scritti lì: non unirla prima |
| Alert e taratura | #21 | Sezione 7 |
| Seconda ondata, motore | #84, #121, #141, #103, #107 | Calendari e festività; dati e comandi mancanti nella timeline; container senza permessi di amministratore (prova su una copia del volume); endpoint LLM di riserva; livelli di impegno veri |
| Seconda ondata, agenti | #20, #29, #30, #44, #79, #80, #81 | Contratti e tool degli agenti, MCP, indicatori condivisi, metodologie e skill |
| Seconda ondata, più grandi | #31, #62, #65, #68 | Notifiche email/Telegram; altri strumenti e broker (prima ETF USA, poi Interactive Brokers); previsioni; altri harness |
| In pausa per scelta di Luca | #24, #36, #73, #74, #75, #76 | Nome, marchio e nuovo frontend. #36: lo stile gli piace, ma è una vista in più, da lasciare in disparte; il lavoro è in due commit sul branch `feat/26-cockpit-views` |
| Non toccare senza chiedere | #19, #35, #69, #101 | Ricerca web, quaderni, mappa più ampia (la piccola è fatta), app native solo se si verificano le condizioni scritte nella issue |

Ordine consigliato: sezioni 3–6, taratura, poi #84 e #141, poi gli agenti partendo da #20 e #29, da cui dipendono gli altri.

## 9. Scelte che aspettano Luca

1. Consegnare i Controlli programmati all'apertura della borsa invece che alle 00:00 UTC. Oggi un controllo già in programma per quella notte annulla un acquisto deciso la sera stessa. Senza urgenza.
2. ATR a 1h e nuovi `k`, dopo il resoconto.
3. Cartella dei backup.
4. #27: OK sui due documenti.

## 10. Limiti noti

- Uno stop messo a mano su Alpaca non viene riconosciuto.
- A borsa chiusa il Portfolio Manager non può chiedere un controllo per il giorno di borsa successivo. Le festività non sono conosciute (#84).
- Prezzi in centesimi anche sotto 1 dollaro.
- `/v1/read/bars` non dice se i dati sono vecchi.
- Alcuni punti danno per scontato Alpaca: tabella in `wiki/artifacts/audit-codice/`.
- `build_test_office` sta nel codice di produzione: andrebbe nei test.
- Il pulsante di backup del cockpit copia solo il database di quel conto.
- OmniRoute va protetto a parte.

**Cockpit**, dal più importante:

1. Vendita, modifica di stop e target, nuovo ordine, Halt e Resume non hanno una prova nel browser.
2. Decisions › History mostra solo le ultime 200 voci tra ordini, proposte e azioni dell'Assistant, e la pagina non lo dice.
3. Un'attività in coda non si può annullare, spostare o avviare subito (#121).
4. «Manage alerts» e «Create alert» sono disattivati; le impostazioni delle notifiche sono vuote (#31).
5. In Home mancano il costo del giorno rispetto al budget e il limite del rischio aperto.
