---
tags:
  - langgraph-orchestration
  - trading-agent
  - codebase-design
---

# Hot Cache — Trading Agent

> Contesto di sessione recente. La wiki vive in `wiki/` dentro il repository `ai-fund`: qui vivono spec, decisioni e priorità, non lo stato verificato del codice.

## Sessioni 2026-12-31 e 2027-01-02 — Redesign del cockpit

- Lavoro e decisioni in [[artifacts/redesign-scoperta]] (#75). Nessun codice.
- Deciso: due prodotti in uno (portafoglio e ufficio di agenti); prima organizzazione e regole, poi l'aspetto; computer e telefono entrambi.
- Si scende un livello alla volta, dal più alto: utilizzi confermati (sei, con «tutto bene?» al centro); oggetti in cinque famiglie confermati; utente e agenti lavorano sulle stesse cose. Regola: una casa sola, tante porte. Il dibattito sta nei thread, senza vista propria. Pagine e menu (livello 4) confermati da Luca; livello 5, i dieci percorsi, confermato; livello 6, l'aspetto: scelto Ufficio, con più grafici e numeri espandibili, colori per ruolo, palette Neutro, design system confermato; schermate (fase 6) alla seconda bozza, rifatta sui commenti di Luca (l'Halt ferma solo l'automatico, le azioni manuali restano sempre possibili; modulo unico per gli ordini; corrispondenza visibile con il broker): mercati separati dal fondo come terminale; una forma diversa per ogni famiglia. Funzioni assegnate a oggetti e utilizzi, priorità da confermare. OpenBot è il metro della qualità, non un elenco di parti.
- Quattro difetti che toccano il denaro (Decisions, Confirm, Halt, Risk gate) ci sono anche nel ramo TypeScript: da correggere dopo la PR #181, se Luca vuole.

## Sessione 2026-12-30 — Cosa prendere da TradingAgents e OpenBot

- Catalogo da spuntare con Luca: [[artifacts/catalogo-tradingagents-openbot]]. Solo analisi, nessun codice; lo sviluppo parte dopo la PR #181 (TypeScript).
- 2026-12-31: catalogo tutto deciso; redesign in una nuova chat, prima disegni e poi codice (→ [[artifacts/handoff-redesign]]).
- 2026-12-31: bull e bear dedicati in ogni ciclo (#183), un agente per ruolo con thread propri, dossier come memoria e contesto nuovo a ogni ciclo (#189); gli agenti chiedono un dato, non una fonte (#185); credenziali broker = conto nell'MVP; dopo l'MVP commissioni (#187), più broker e utenti (#186), altri mercati e strumenti (#84, #62).
- Già deciso: una pagina ciascuno per fonti dati, provider LLM, runtime, broker e skill, valide per tutto il sistema, con chiavi API; skill aggiornate solo con «Update»; Quant al posto di Technical; fonte per ogni numero; `install.sh` con porta fissa 4318.
- Riferimento per l'esperienza d'uso: OpenBot (molte impostazioni chiare, controllo per agente, robustezza), voci U1–U20.
- Il codice di OpenBot non si copia: licenza non commerciale. Il redesign viene per ultimo, in un'altra chat.

## Sessione 2026-12-23 — AI Fund aggiornato su Debian

- Gira la versione `d55e2e8`. Le posizioni aperte hanno stop e target GTC messi a mano, che AI Fund non riconosce: l'avviso «senza stop» è falso.
- **Fusi orari (#168)**: una fonte nuova va dichiarata in `data/vendor_times.py`, altrimenti i suoi orari sono rifiutati.
- **Attività in coda (#121)**: dal cockpit si annullano, si avviano subito o si spostano (`change_task`); non quelle già partite.
- **Regola per tutto il progetto (Luca, ADR 0011)**: ogni dato ha un contratto nostro, un parser per fonte e un risultato unico. Primo caso il calendario economico (#164).
- Aperti:  Pi con Node 26, copie automatiche collegate a `ai-fund-backups/automatic`. OmniRoute ora chiede la chiave. Dettagli nel log.

## Sessione 2026-12-22 — Prima ondata unita in `main`

- **Chiuse**: #16, #17, #54, #66, #77, #87, #100. Unite le PR #86, #88–#91, #94–#97, #102, #104, #105 e #108.
- **Agenti su Pi**: unito con la PR #105; il ciclo scritto a mano non esiste più.
- **Audit del codice**: unito con la PR #92. Comando `trading-agent`, variabili `TRADING_AGENT_*` e `config/settings.py` eliminati; una sola tabella delle barre, con 30m e 1w funzionanti ovunque.
- **Agenti esterni e login**: uniti con le PR #114 e #117. Restano da provare su Debian Claude Code e Codex reali e l'accesso da un altro dispositivo con Tailscale; OmniRoute va protetto a parte.
- **Unite nel pomeriggio**: valutazione dei trade (#119), installazione (#120), timeline (#122), scossoni di mercato (#124), comando di sviluppo (#125), difetti sui dati (#126).
- **Unite la sera**: lezioni nei cicli (#127), README (#129), consegne ritentate (#132), stato del Runtime con soli valori veri (#131), prompt senza paper/live (#133), bilanci (#135), scelta «Order approval» (#139), vendite ripetute (#140), difetti del backend (#142), letture fallite dichiarate (#143), link (#144).
- **Unite dopo**: Halt su tutti gli ordini (#147), stop e target GTC (#149), un controllo per ogni ciclo (#150), trailing stop e prezzi in centesimi (#154), script di taratura (#156), prova nel browser (#146), mappa dell'analisi (#152), pannelli separati (#153). Chiuse #14, #46, #148, #151.
- **Cockpit e conti** (#155, #160, #161): nessuna pagina prima di conoscere il conto, il conto lo cambia solo l'utente, anche Assistant e ricerca dichiarano le letture fallite.
- **Valutazione dei trade completa** (#25): valutazione di Luca (#155) e filtri (#159). #36 in pausa: stile approvato, ma è una vista in più.
- **Per continuare su Debian**: [[artifacts/handoff-debian]].
- **Ordini, da provare su un conto**: stop e target ancora attivi il giorno dopo, scadenza dei GTC dopo circa 90 giorni, lettura dello stop dopo una chiusura parziale. Uno stop messo a mano su Alpaca non viene riconosciuto.
- **Ordini, ancora aperto**: le bozze usano l'ATR giornaliero e non quello a 1h deciso il 2026-11-20; si cambia insieme ai `k` tarati.
- **Da cercare su Debian**: cicli con esito `interrupted` subito dopo l'invio di un ordine (difetto corretto in #150).
- `cd frontend && npm run e2e` prova browser, API, Runtime e database su dati sintetici; `docs/frontend.md` elenca ciò che manca al cockpit.
- `scripts/e2e_cockpit_server.py` avvia il cockpit vero su dati sintetici per le prove nel browser.
- **In attesa della macchina Debian**: taratura dei `k` degli alert (#21), vendor reali (#18, #27), notizie in tempo reale (PR #93), immagine Docker con Node, un ciclo reale con Pi, prova sul conto paper (#22).
- **Prima di aggiornare l'istanza Debian**: copia del volume `/data`; se OmniRoute gira in Docker, aggiungere `COMPOSE_FILE=compose.yaml:compose.omniroute.yaml` al `.env`; rinominare `TRADING_AGENT_*` in `AI_FUND_*`; controllare l'embargo sugli utili salvato nei limiti di rischio (un vecchio 2 ora blocca davvero gli acquisti; 0 lo spegne); sapere che gli agenti ora leggono i loro prompt e quindi si comporteranno in modo diverso.
- Le decisioni del giorno sono nel decision-log. Risposte ai commenti dell'audit in `wiki/artifacts/audit-codice/`.

## Sessione 2026-12-21 — Chiusura delle issue aperte, divise per area

- Luca ha chiesto di portare a termine tutte le issue aperte in sotto-sessioni e di aggiornare `main`. Una PR per gruppo; la sessione coordinatrice controlla, unisce e aggiorna la wiki.
- Regola nuova: Python semplice, poco codice, stile Ponytail (→ `AGENTS.md`).
- Decisioni del giorno: tema chiaro + scuro, conviction a 5 livelli, indicatori degli agenti usabili subito, ETF USA e poi Interactive Brokers (→ decision-log).
- L'audit manuale di Luca (commenti fino a `data/refresh.py`) diventa lavoro: ogni commento trova risposta in codice più chiaro, in una issue o in una spiegazione nella wiki.

## Sessione 2026-12-14 — Rimozione dal tracking dei file ignorati (issue #71)

- Luca ha approvato di rimuovere dalla versione GitHub corrente tutti i percorsi già tracciati che corrispondono al `.gitignore`, conservandoli sul disco locale; nessuna riscrittura della cronologia.
- Sul branch `fix/71-untrack-ignored-files` sono stati rimossi dall'indice 138 percorsi, inclusi skill `.agents/` e relativi link. Le copie locali sono rimaste; `git ls-files -ci --exclude-standard` non restituisce percorsi.
- La modifica preesistente di Luca a `.gitignore` è stata mantenuta. Commit `8475464` e PR #72 pubblicati; test offline backend e build frontend superati. PR in attesa di merge.

## Sessione 2026-12-11 — Refactoring e hardening (issue #61)

- Branch `refactor/61-repo-cleanup`. Track A: eliminazione codice morto, rottura dei cicli tra package, parsing condiviso di bozze e stato ticker, divisione dei file > 400 righe, config centralizzata, rinomina `trading-agent` → `ai-fund` (env `AI_FUND_*` con fallback), doc aggiornate. Track B: difetti B1–B13 con test rosso prima del fix.
- Decisioni di Luca: package piatti, doc non spostate ma deduplicate, dati locali in `./var`, UI toccata solo con approvazione, componenti `ds/ui` inutilizzati tenuti se potenzialmente utili (eliminati solo i duplicati). Idea nuova: prompt degli agenti modificabili dalla UI.
- **Stato 2026-12-12**: Track A quasi chiusa. Zero cicli tra package; file grandi divisi in mixin (OfficeDB, ReadModel, OrderFlow, CycleRunner, Office, ControlStore, DataCache, TradeManager, OpenBBProvider, BridgeRunner, AgentEnvironment); `config/env.py`, `config/defaults.py`, `config/paths.py`; nomi interni `ai-fund`; test rinominati per comportamento; `docs/architecture.md` e `docs/storage.md` riscritti; ADR 0008. 749 test verdi, ruff pulito. Restano sopra 400 righe solo file giustificati in `docs/architecture.md` e 3 file UI in attesa di approvazione.
- **Nuovo difetto B14**: il riepilogo del briefing Bridge è testo da template ma registra una chiamata LLM finta (`my-combo`, 150/40 token, $0,005) che falsa costi e uso mostrati in UI.
- **Stato 2026-12-12 (sera)**: Track A chiusa, Track B chiusa. Difetti corretti con test rosso prima: B1 halt che segnava cancellati ordini ancora vivi al broker; B2 lock OpenBB senza timeout (ora 60 s su lock e chiamata); B3 rischio sottostimato su errore di lettura (ora fail closed); B4 stop placeholder registrato in silenzio; B5–B8 fallback silenziosi ora loggati; B9/B10 69 `except` larghi silenziosi eliminati, con test AST che lo impedisce; B11 errore del provider news ora arriva all'agente; adapter Alpaca: errore di rete non letto più come "ordine inesistente", clock broker e cancel delle gambe in fail closed; B12 CLI `ai-fund` e env `AI_FUND_*` con fallback e avviso (ADR 0009); B13 dati locali nuovi in `./var`, `./data` resta se ha già dati; B14 riepilogo briefing scritto dall'LLM del Bridge con uso reale; trailing stop collegato al sync del portafoglio (broker prima, niente trailing su livelli placeholder). Trovati e corretti anche: backup fuori dal volume `/data`, DB locali e dev secrets copiati nell'immagine. 793 test verdi, ruff pulito, build immagine e smoke del cockpit demo ok.
- **Decisioni di Luca 2026-12-12**: piano di Track A e B confermato; pagina Accounts e compose/Dockerfile passati ad `AI_FUND_*` e `ai-fund` (volume e file DB invariati). Resta da verificare da Luca il trailing stop sul conto paper; `config/settings.py` usato solo dai test, tenuto per decisione.
- `.gitignore` ignorava tutta la cartella `data/` (package Python e dati locali insieme): ora ignora solo DB, backup, account e dev secrets; tracciate 5 pagine `wiki/system/data/*` che erano rimaste fuori.

## Sessione 2026-12-11 — Audit feature pianificate vs implementate

- Fotografia completa in [[syntheses/feature-gap-2026-12-11]]: per ogni feature come doveva funzionare e cosa c'è nel codice.
- **Già nel codice ma ancora aperti su board/issue**: alert a chiusura barra S9 (#21), Bridge agent (#23), repo unico (#28), credenziali dalla UI (#15). La card SMA v1 ✅ si riferisce a codice rimosso.
- **Gap principali**: emulatore commissioni (la wiki cita `CommissionModel`, sparito con `tradingagents/`), strategia MVP non codificata, nessun backtest, nessun substrato tesi↔esito, `office.toml`/`.env.example` ancora fonte dei default (ADR 0007 slice 4), contratto `Vendor` assente.
- **Divergenze da decidere**: conviction float 0–1 nel codice vs enum a 5 livelli in wiki; `PRODUCT.md` (scuro, Legend) vs `DESIGN.md` (banking app chiara). Entrambe ora card 🟠 in board.
- **Allineamento fatto**: board aggiornata (S9, cockpit, Bridge spuntati; SMA v1 rimossa; nuove card 🔴 strategia+backtest, tesi↔esito, ADR 0007); pagine che citavano `tradingagents/`/`brain/` come implementati riscritte come storiche. Le 23 copie obsolete in radice di `wiki/system/` sono state eliminate: valgono solo le pagine in sottocartella (`system/investment/…`, `system/orchestration/…`).

## Sessione 2026-12-08 — Fix di produzione, repo solo inglese, revisione log giornaliera

- **Ordini**: inviati subito ad Alpaca anche a mercato chiuso (Alpaca tiene i bracket DAY fino alla sessione; deciso il 2026-12-22 il passaggio a GTC). Un solo ordine di entrata attivo per (ticker, lato): stessa bozza idempotente, bozza diversa sostituisce la vecchia (`superseded`); fill parziale, stato broker illeggibile o cancel fallito → rinvio.
- **Cicli e slot**: l'Ufficio ha un pool persistente di `max_parallel` worker; uno slot liberato avvia subito il task successivo (`cycle.closed` sveglia lo scheduler). Ogni ciclo si chiude in un `finally`; all'avvio i cicli rimasti `open` diventano `interrupted` e tornano in coda (`source=recovery`).
- **Portafoglio**: sync ogni 15 s a mercato aperto, 60 s chiuso, e subito a ogni trade update; snapshot ed evento solo se lo stato cambia.
- **Riserva di cassa al 5%** (decisione di Luca), modificabile da Settings → Risk gate. Le pagine che citano il 10% sono storiche.
- **Repo 100% inglese** fuori da `wiki/` (regola in `AGENTS.md`, `CLAUDE.md`, `docs/code-standards.md`): file rinominati, codice, prompt degli agenti, UI, documenti tradotti. Esito di sistema `rimando` → `auto_deferred` (migrazione 014); conto adottato «Main».
- **Standard di codice adottati**: `docs/code-standards.md` (invarianti di ciclo di vita, DB unica verità, niente `except Exception` silenziosi, checklist PR).
- **Revisione log giornaliera**: timer systemd utente `ai-fund-log-review.timer` (07:30) → `ops/log-review/run.sh` raccoglie 24 h di evidenze (DB eventi/cicli/task/ordini/errori tool/LLM + log del container), un modello gratuito via OpenCode (agente `plan`, sola lettura) cerca bug, comportamenti sospetti e disallineamenti con la wiki; report in `~/ai-fund-log-reviews/<data>.md`.

## Sessione 2026-12-06 — Fette OpenBB e container unico in produzione

- **OpenBB unico layer dati** (`data/openbb_catalog.py`, `data/openbb_gateway.py`): 18 vendor e 180 comandi letti per introspezione; Yahoo passa da OpenBB, adapter diretti eliminati; vendor per tipo di dato in `data.vendor.*` (DB); `GET /v1/read/data_catalog`. `openbb` ora è dipendenza obbligatoria. Da fare: inserirlo nell'interfaccia `Vendor` (ADR 0007 punto 9).
- **Container unico con login**: il motore serve il cockpit; via nginx e token API; setup password dal browser, sessioni, file `reset-password`, token interno della CLI. Volume spostato su `/data`: su `/app/data` copriva il package Python `data/` e il container eseguiva codice vecchio salvato nel volume.
- **In produzione** su `fund.tail0f7f67.ts.net` (porta 4318): DB esistente preservato, broker connesso, barre AAPL da OpenBB. Backup del volume prima del deploy in `~/ai-fund-backups/`. Il cockpit chiede di creare la password al primo accesso.
- OpenCode (`kilo/kilo-auto/free`): la fetta OpenBB è andata a buon fine; quella del login si è interrotta due volte ed è stata completata a mano.

## Sessione 2026-12-06 — Segreti persistenti e direzione «zero configurazione»

- **Wiki spostata** in `ai-fund/wiki/`: il repository adiacente `trading-agent-wiki` non è più il riferimento. `AGENTS.md`, `GLOSSARY.md` e i link in `docs/` puntano a `wiki/`.
- **Fix segreti**: le chiavi salvate dal cockpit finivano in `~/.config/trading-agent/secrets.env` dentro il container (fuori dal volume, perse a ogni rebuild) e il motore non le leggeva all'avvio. Ora il file sta accanto al DB (`/app/data/secrets.env`, stesso volume) e `Runtime.from_settings()` lo sovrappone all'ambiente (`storage.secrets.runtime_env`). Una chiave nuova vale dal riavvio successivo (`apply: restart`). Verificato in Docker con ricreazione del container.
- **Direzione decisa da Luca** (da progettare): prodotto *frontend-centrico*, nessun `.env` né file di config. Un comando, poi il browser: primo avvio guidato con password, configurazione tutta nel DB. Account = nome + broker (URL + chiavi), con propri endpoint LLM e proprie credenziali dei vendor dati; più account in un solo processo, un DB per account. OpenBB unico punto per tutti i dati e tutti i suoi vendor (Yahoo compreso, niente adapter Yahoo duplicati). `office.toml` e `.env` da eliminare. Decisioni chiuse con Luca e scritte in `docs/adr/0007-zero-config-multi-account.md`: un SQLite per conto + DB di controllo, password con hash e recupero via file `reset-password`, pulsante «Riavvia conto», strato `Vendor` nostro con OpenBB come implementazione. OpenBB come layer dati delegato a OpenCode sul branch `feat/openbb-data-layer`.

## Sessione 2026-12-06 — Chat Luca ↔ Salvatore: nuove feature e direzione prodotto

- **Salvatore suggerisce**: mappa geografica degli investimenti con metriche per area (es. Giappone +10%, US −14%, tech +20%, consumer staples −20%); grafico a torta equity/bond/commodities/cash; grafico per settori con proprie metriche; registro transazioni; replicare Alphaspread (DCF buildato custom per valore intrinseco e target price).
- **Luca decide**: emulatore commissioni (commissioni *expected* dal broker incluse nel rischio/rendimento e nel net EV); Alphaspread dentro come prossima feature future; l'agento legge le metriche direttamente come numeri via query diretta (no screenshot, troppo costosi in token); broker attuale solo stock US, il definitivo farà tutto il resto (multi-asset esce dallo scope MVP).
- **Contesto**: tutto quanto sopra è Post-MVP (MVP = stock-only/USD-only). Registrato in [[system/foundation/decision-log]], [[system/interface/observability-dashboard]], [[system/investment/cost-accounting]], [[system/foundation/ideas-log]] e card in [[artifacts/project-board]].

## Sessione 2026-12-06 — Demo pubblica del cockpit su GitHub Pages

- Creata la build demo statica (`vite build --mode demo`) con base `/ai-fund/`, `HashRouter` e `DemoRuntimeClient`: toy data in memoria, nessuna chiamata a Runtime, broker o LLM.
- Dataset sintetico completo per portafoglio, ordini, trade, agenti, chat, notizie, calendario, dossier, proposte, impostazioni e Bridge; comandi demo coerenti (approvazioni, decisioni, watchlist, chat) e reset dello stato iniziale.
- Badge demo, account «DEMO · paper account» e pulsante di reset. Build normale invariata.
- Workflow `.github/workflows/pages.yml` (deploy solo da `main`, action pinnate, check di isolamento) e build demo aggiunta alla CI delle PR.
- Verifica locale: build demo e build normale, navigazione di tutte le pagine con Playwright, nessuna richiesta di rete verso il Runtime. La pubblicazione richiede l'abilitazione manuale di Pages con source «GitHub Actions».
- → [[system/interface/frontend-module#Demo statica pubblica — 2026-12-06]] · [[system/foundation/decision-log]] · `README.md`, `docs/frontend.md`

## Sessione 2026-11-22 — Flusso GitHub

- Issue → branch → PR → CI → merge manuale. Workflow CI e release SemVer da `main` preparati in locale; nessuna integrazione Linear o migrazione del vault. → [[system/foundation/git-workflow]]

## Sessione 2026-11-20 — Runtime unico (implementato, corretto e verificato, S1–S8 + R1–R12)

- **Secondo giro di review**: corretti N1–N4 e il percorso DB di produzione (N6); N5 rinviato. Evidenze e limiti in [[system/foundation/implementation-status#Secondo giro Runtime — 2026-11-20]]. Nessuna prova con Alpaca reale.
- **Review e correzioni (stessa data)**: verificati 304 test verdi iniziali e smoke con Office di test. Risolti test-first tutti i 12 problemi evidenziati in `.scratch/core-runtime/review.md` (R1–R12):
  - Centralizzazione credenziali Alpaca e riconciliazione automatica all'avvio e ad ogni reconnect.
  - Submit ordini a 2 fasi: in caso di errore l'esito resta incerto in `submitting`; la riconciliazione cerca tramite `client_order_id` (codice `9f0655d`, smoke offline con broker che accetta e poi va in timeout). Anche i rifiuti definitivi restano in attesa, perché non sono distinti dagli errori ambigui.
  - `RefreshData` asincrono con HTTP 202 ed emissione dell'evento `data.refreshed` al termine del download.
  - Riconciliazione offline che rileva fill avvenuti a runtime spento e crea i relativi Trade (o chiude trade per posizioni broker chiuse), con idempotenza e generazione eventi.
  - Scadenze reali per tutti i job nello scheduler e tracciamento persistente dell'ultima esecuzione tramite eventi `job.ran`.
  - Eliminazione eventi duplicati (`halt.changed`, `order.approved`, `order.rejected`), emessi esclusivamente dal dominio.
  - Riesecuzione del Risk Gate con contesto fresco all'approvazione manuale degli ordini.
  - SSE conforme: subscribe prima del replay, deduplica ID, coda per client con chiusura su overflow per forzare il replay, bridge asincrono non bloccante.
  - Prevenzione busy-loop con backoff di 1s su task scaduti non consegnabili.
  - Acquisizione anticipata del lock OS esclusivo in CLI prima di toccare DB; conferme interattive con flag `--yes` per halt/resume/approval; token comparato con `hmac.compare_digest`.
  - Protocollo `BrokerUpdateStream` formalizzato; 336 test offline verdi.
- **Implementazione completata (branch `docs/agent-restart`)**: completate e verificate tutte le fette S1–S8 di `.scratch/core-runtime/spec.md`. Suite di 336 test offline verde, `ruff check .` pulito, smoke test finale verde.
- **S1 (Event log + bus)**: migrazione 002 con tabella `events`, `OfficeDB.transaction()` re-entrante con hook `on_commit` transazionali, bus in-process con code e listener sincroni.
- **S2 (Facade comandi e letture)**: comandi pydantic tipizzati con idempotenza su `command.accepted`, query DTO con connessioni SQLite `mode=ro`, logica `Say`→PM nei command handler di dominio.
- **S3 (Scheduler event-driven)**: loop a zero polling basato su `min(next_due_ts(), min(job.next_run()))` e `Waiter` astratto risvegliato da eventi di dominio (`task.enqueued`, `task.failed`, `halt.changed`, `runtime.stopped`). Registro job periodici (`data_refresh`, `retention`, `market_analyst_fixed`, `expire_pending`, `release_queued`). `Office.run(poll_interval)` eliminato.
- **S4 (Eventi interni)**: instrumentation `event_log` in `SystemHalt` (`halt.changed`), `OrderFlow` (`order.created`, `order.approved`, `order.rejected`), `TradeManager` (`trade.opened`, `trade.closed`), `Office` (`task.delivered`, `cycle.opened`), `CycleRunner` (`cycle.closed`).
- **S5 (HTTP + SSE + single-writer lock)**: server FastAPI (`/v1/health`, `/v1/commands/{name}`, `/v1/read/{name}`, `/v1/events` SSE con replay da `Last-Event-ID` / `?after=` e stream live), autenticazione Bearer obbligatoria su bind non-loopback, lock esclusivo OS `<db>.lock` via `fcntl.flock` contro istanze concorrenti.
- **S6 (CLI client sottile)**: `interface/cli.py` migrato a client HTTP sottile tramite `RuntimeClient`; codice di uscita 2 esplicito a Runtime offline; zero import di `build_office` o `OfficeDB` in `interface/`; `tests/interface/test_cli.py` riscritto con `TestClient`.
- **S7 (Broker stream + TradeManager)**: `AlpacaTradeUpdateStream` in thread background con riconciliazione automatica all'avvio e riconnessione; `OrderFlow.apply_broker_update` gestisce fill e collega `TradeManager.record_entry_fill` e `record_exit_fill`; rimosso `order_sync_interval`.
- **S8 (Docker e documentazione)**: `compose.engine.yaml` con healthcheck su `/v1/health` e porta `8765`, `Dockerfile.engine` aggiornato con `COPY runtime`, documentazione e wiki allineate.
- **Deciso anche per S9 (goal successivo)**: timeframe globale 1h (ATR degli ordini compreso, `k` da ritarare), trailing e Alert con job a chiusura barra, quattro condizioni di Alert, cooldown 3 ore, trimestrali solo per le posizioni → fetta S9, goal successivo. Repo allineati con GitHub; regola di sync in `AGENTS.md`.
- **Prossimo**: Review e merge del Core Runtime, poi avvio della fetta S9.

## Sessione 2026-11-18 — Ripresa e intervista sui sei agenti

- **Implementazione MVP avviata (branch `docs/agent-restart`)**: motore, CLI `trading-agent`, DB, tool, flusso ordine, prompt in bozza; 376 test offline. Non ancora fatti: smoke test reale (LLM + Alpaca paper), revisione prompt, pulizia prototipo. Per le chiamate delegate usare solo `my-combo`, mai `free`.
- Q57–Q68 quasi tutte decise: *Scheduled task* unico richiamo degli agenti; DB come cache; Docker sul Minisforum; 30 posizioni massime; Inbox; log completo di ogni Trade; schema DB da riprogettare. Poi decise anche Q59 (log e dati finanziari organizzati per tipo), downsampling, vendite a specchio, test. Intervista chiusa. **Spec MVP scritto** nel repository: `.scratch/agent-mvp/spec.md` (branch `docs/agent-restart`), tracker locale in `.scratch/agent-mvp/`. Prossimo: `/to-tickets`.
- Q46–Q56 decise: resta il nostro codice (OpenAlice come reference, workspace per ticker post-MVP; confronto in [[prior-art/openalice-vs-trading-agent]]); `schedule_task` sostituisce `next_check_date`; approvazione automatica attiva per ora sul paper; trailing stop a formula ATR. Prossimo passo: conferma comprensione condivisa, poi spec.
- **Direzione (Luca):** ispirarsi alle idee di OpenAlice, cioè laboratorio, ambiente e «sistema operativo per la finanza» (workspace, issue con schedule, inbox, entità tracciate, Trading as Git). Da tradurre in decisioni concrete prima dello spec → [[prior-art/libraries/openalice]].
- Round Q28–Q45 deciso: tool per agente con parametri ([[system/agents/agent-tools]]); Valutatore post-MVP; Market Analyst fuori dai cicli; cicli paralleli; watchlist del PM; Alert ripetuti come messaggio o fusione; trailing stop deterministico; sforzo di ragionamento per agente; agenti ignari di paper/live; coda di approvazione umana degli ordini; kill switch; costi su DB. Nuova reference [[prior-art/libraries/openalice]]; il "Neuroespresso optimizer" è [[prior-art/libraries/cvx-portfolio-optimizer]].
- Scartata una traduzione automatica in inglese, mai committata, che aveva rovinato 102 pagine locali; wiki riallineata a origin. Ripristinato nel repository il codice cancellato per errore (branch `docs/agent-restart`, 200 test passati).
- Decisioni Luca: agenti pari con scambio di messaggi; PM riceve gli alert, avvia, valida e decide; Risk a due livelli (Risk Analyst + Risk Gate deterministico); routing MVP con richiamo a tetto, pronto per PM libero; confine Market/Sentiment confermato; «Analyst» al posto di «desk»; `pm_omniroute` da eliminare; chat separate per agente e argomento con tool di messaggistica e compattazione a ogni ciclo; il ciclo lo chiude solo il PM (tetto globale); termini Alert / Trigger engine / Ciclo di analisi; Analyst = LLM + tool deterministici. Poi: ufficio a messaggi con PM orchestratore e messaggio di apertura a ogni Analyst; Rimando alla `next_check_date` come decisione e come default a budget esaurito; tool per subagent; bracket order con entrata proposta dal Risk Analyst, size/TP/SL deterministici, validazione del PM, Risk Gate sui limiti rigidi. PM: accetta (buy/sell, no short) + `next_check_date`, rimanda + `next_check_date`, oppure scrive agli agenti; subagent in sola lettura. Bozza automatica dell'ordine sull'impianto ATR del 2026-06-04 (agenti modificano solo coefficienti); budget globale generoso anti-loop con Rimando. Glossario in `GLOSSARY.md` del repository. → [[system/foundation/decision-log]] · [[system/agents/agent-behaviors]]

## Sessione 2026-11-12 — Direzione cockpit UI

- La UI è una console operativa completa, non una dashboard in sola consultazione. React + TypeScript + Vite/npm; struttura visuale ancora da definire. Deve includere gestione di configurazioni personali, state, strategie, provider collegati, agenti, workflow, osservabilità, audit e controlli operativi.
- Evoluzione **Post-MVP**: Configuration & State Agent conversazionale per modificare in linguaggio naturale configurazioni, state, strategie e provider autorizzati. Richiede preview/diff, validazione, conferma, API tipizzate e audit; non interviene su codice sorgente, prompt protetti o segreti. Nel MVP le modifiche si fanno tramite controlli UI strutturati; azioni finanziarie e ordini mantengono gate separati.

## Sessione 2026-11-05 — Riconciliazione wiki

- Documentazione preesistente e log storici conservati; la board resta l'unica sequenza attiva della ripartenza. Il bridge Telegram è codice locale non tracciato, non una funzionalità pubblicata; nessuna verifica Telegram reale attestata. → [[artifacts/project-board]] · [[system/interface/telegram-claude-bridge]]

## Sessione 2026-11-05 — Sei agenti e confini

- Luca decide sei agenti distinti: Market, Sentiment, Technical, Fundamental, Risk e Portfolio Manager; i gruppi canvas sono solo visivi. Prima verificare il codice residuo e definire gli agenti. Il grafo sta sotto `agents`; trigger, grafo e tool sono distinti. Nomi e collocazione dei trigger/workflow esterni e cartelle `orchestration`/`steps` aperti fino alla valutazione del codice, non crearle ora. Portabilità LangGraph/Hermes/Pi/Claude Code da ricercare dopo, non acquisita. → [[artifacts/project-board]] · [[system/agents/agent-behaviors]] · [[system/foundation/codebase-architecture#Decisione e confini — 2026-11-05]] · [[system/foundation/decision-log]]

## Sessione 2026-11-04 — Canvas e confini (superata per numero agenti e distinzione concettuale)

- Luca sceglie [[artifacts/architettura.canvas]] come fonte di verità prioritaria del design nei dubbi; altri canvas sono idee/reference. Le interpretazioni due desk/quattro aree vanno chiarite, senza fissare il numero di agenti. Provider organizzati per funzione broker/dati/modelli, non vendor; tree e distinzione steps/grafi/trigger restano in discussione. Reviewer PM sperimentale interamente accantonato: il PM del canvas resta; destinazione del codice da decidere, nessuna cancellazione richiesta. → [[system/foundation/decision-log]] · [[system/foundation/architecture]]

## Sessione 2026-11-04 — Priorità di ripartenza (contesto precedente)

- Luca sostituisce la priorità harness-first: unica sequenza operativa nella [[artifacts/project-board#Priorità operative correnti — 2026-11-04]]. Tree/componenti da definire insieme, canvas prioritario scelto, poi workflow agentico testato con fake, tool, adapter/provider e dati reali, frontend. Altri filoni sospesi, non cancellati. Risk/safety deterministici, nessuna esecuzione reale; nessun tree approvato. → [[system/foundation/codebase-architecture#Proposta da discutere — 2026-11-04]] · [[system/foundation/decision-log]]

## Sessione 2026-11-04 — Chiarimento dati di mercato

- Luca conferma OpenBB SDK come percorso principale per dati di mercato, non Yahoo diretto prioritario; Alpaca fornisce i dati di portafoglio. Il provider sottostante a OpenBB va distinto e tracciato; nessuna esclusività implicita, policy fallback ancora aperta. → [[system/data/data-vendors]] · [[system/foundation/decision-log]]

## Sessione 2026-11-02 — Review PM sperimentale

- Workspace non committato: reviewer OmniRoute locale `my-combo` e gate PM sperimentale. Verificato provider simulato → OmniRoute reale → risk → dashboard: pending, nessun submit al broker simulato. Retry e riconciliazione verificati offline. Suite: 157 passati, 1 saltato; Ruff pulito. Le citazioni non certificano la qualità della tesi; non usare il percorso con broker operativo.

## Sessione 2026-11-02 — Provenance desk tecnico

- Il desk tecnico espone nome, fonte, versione formula e istante delle valutazioni quantitative ricevute invece di evidenze segnaposto. Non verifica la qualità delle fonti e non abilita il gate PM. Test mirati dashboard: 15 passati; Ruff pulito.

## Sessione 2026-11-02 — Audit PM pending

- L'audit delle decisioni pending dichiara la review PM non disponibile, senza presentare come accertate eventuali lacune tecniche o dei desk. Test offline su dashboard e paper: 22 passati; Ruff pulito. Nessuna nuova autorizzazione di trading.

## Sessione 2026-11-02 — Verifica baseline

- Sul workspace corrente: `uv run pytest -q -rs` → 144 passati, 1 saltato (letture Alpaca paper opzionali, `--alpaca-paper`), 2 warning di deprecazione. Il conteggio include test locali non tracciati preesistenti. Ruff e build frontend passati.
- Nessuna nuova review PM o prova E2E completa: il gate resta intenzionalmente pending. Le modifiche locali preesistenti restano da preservare.

## Sessione 2026-11-02 — Coerenza rischio paper

- Il desk market può ricevere una quotazione di un proxy indipendente; non equivale a un'analisi macro. Il PM rimane intenzionalmente pending anche con evidenze in tutti i desk: la sola presenza di dati non è una decisione.
- Il desk fundamentals può ricevere capitalizzazione corrente da Yahoo con tempo di osservazione; verificati test offline e una richiesta AAPL reale. Non è point-in-time per backtest né analisi completa; persistenza ancora aperta.
- Adapter Alpaca news opzionale alimenta il desk sentiment con titoli attribuiti; non deduce automaticamente sentiment. Verifica di disponibilità provider reale e test offline di normalizzazione; paginazione, audit delle fonti e sintesi LLM restano aperti.
- `run_provider_research_cycle` usa la chiusura di una barra persistita nel contesto del desk tecnico e come prezzo della review; test offline provider simulato → SQLite → desk → dashboard. L'ATR Wilder a 14 periodi è calcolato dalle barre di una sola fonte; storico insufficiente o timestamp duplicati vengono rifiutati. La freschezza è verificata rispetto a `as_of` e `max_age` espliciti; le barre mancanti sono rifiutate rispetto a timestamp attesi forniti dal chiamante. Per barre giornaliere Alpaca la sequenza può provenire dal calendario Alpaca; verifica offline delle festività e controllo puntuale dei timestamp reali Alpaca. Per hourly genera le etichette intere che sovrappongono la sessione regolare, gestendo chiusure anticipate; le barre del feed possono includere extended-hours. Le fonti per gli altri desk restano aperte. Non è un ciclo automatico di trading pronto.
- Il grafo di ricerca mantiene `pending` le decisioni con desk senza evidenze; `run_research_cycle` non invia ordini se la decisione non è approvata. I desk provider-backed restano da implementare e il ciclo diretto rimane accessibile separatamente.
- La composizione `workflows.paper_runtime` collega ciclo, gateway Alpaca e SQLite; factory configurata per il solo endpoint paper. Il 2026-11-02 un bracket AAPL non marketable è stato inviato attraverso il ciclo al paper broker, cancellato e riconciliato `CANCELLED`; broker: quantità eseguita 0. State e portfolio erano fixture controllate: non è una verifica provider→decisione. Audit isolato in `/tmp/trading-agent-smoke-96edecf66fcf497b.db`.
- Nel repository la review Risk Analyst e il trade cycle condividono la policy provvisoria di sizing ATR; il ciclo rivaluta comunque il rischio prima dell'invio. Parametri da validare in backtest.
- Test offline mirato: review → ciclo con gateway simulato → SQLite → dashboard HTTP. Non dimostra un ordine Alpaca né una pipeline provider completa. Dettagli verificabili nel repository, `docs/architecture.md`.

## Sessione 2026-11-02 — Roadmap centralizzata quantitativa e RAG

- Luca ha chiesto di centralizzare la roadmap in [[artifacts/piano-operativo-trading-agent]].
- Aggiunti alla roadmap: studio/adozione di Qlib e `caalopezgo/quantlab` dietro un modulo proprio di quantitative research; adapter vectorbt per backtesting accessibile a umano e agenti; riuso selettivo di codice compatibile da `TauricResearch/TradingAgents`; studio/implementazione futura di PostgreSQL, pgvector, FTS e RAG, con RAG come feature futura prioritaria.
- Stato: **decisione/roadmap, non implementazione**. SQLite resta il primo adapter verificato; nessuna migrazione a PostgreSQL è autorizzata senza benchmark e schema review.
- Board e decision log aggiornati con link alla roadmap centrale.

## Sessione 2026-11-01 — Formule tecniche su main

- Portato su `main` il commit `02db44e` (`feat: add standard technical indicator formulas`), originato dal branch tecnico `worktree-standard-indicators`.
- `analysis.indicators` espone SMA, EMA, RSI Wilder, MACD, ATR Wilder e Pivot Points classici come funzioni pure testate.
- La materializzazione persistente resta SMA v1: nessuna estensione del worker o della dashboard è stata introdotta senza parametri MVP e versioni formula chiusi.
- Verifica del branch tecnico: suite **64 passed, 1 skipped**; Ruff check e format passati.

## Sessione 2026-11-01 — Verifica coordinatore dello stato repository

- Verificato `/home/luca/trading-agent` su `main`: suite offline **64 passed, 1 skipped** con `uv run pytest`.
- Il repository contiene e verifica il flusso provider → SQLite deduplicato/provenienza → outbox/SMA materializzata → cockpit con osservabilità; agenti, LangGraph, strategia/backtest e execution ordini non sono ancora implementati.
- Rilevato lavoro locale non committato per il bridge Telegram (`telegram-claude/`, test dedicato, extra `telegram` in `pyproject.toml`/`uv.lock`); bridge verificato solo offline, nessuna prova Telegram reale.
- Prossimo ordine raccomandato: chiudere decisioni MVP su strategia/Risk Analyst/Market-Sentiment, consolidare policy vendor/freshness/retention e verificare un flusso end-to-end prima di costruire orchestration agentica.

## Sessione 2026-11-01 — Verifica end-to-end Alpaca paper

- Verificato direttamente con credenziali locali via `uv run --env-file .env`, senza ordini: integration test Alpaca paper **1 passed**.
- Flusso reale su database temporaneo: Alpaca Market Data AAPL/feed IEX → ingestion **84 barre** → SQLite → outbox → **65 SMA materializzate e leggibili** → snapshot portfolio Alpaca → dashboard read model/API; `source=alpaca`.
- Corretto `data/providers/alpaca_market_data.py`: l'SDK restituisce oggetti `Bar`, non solo mapping. Il parser ora supporta entrambi i formati. Verifica Ruff passata.
- Nota operativa: il worker rispetta `available_at`; con un timestamp futuro può materializzare zero eventi immediatamente. È comportamento atteso.

## Sessione 2026-11-02 — Correzione modello strategia vs agent system

- Luca ha chiarito che una sequenza deterministica fissa di indicatori/soglie non è il Trading Agent ma solo una baseline quantitativa; il sistema deve essere agentico e tool-centric.
- Integrato nel piano operativo: separazione `QuantitativeEvaluation` → `ResearchState` → `InvestmentState` → `TradeIntent`; gli agenti interpretano evidenze e conflitti, il codice deterministico calcola numeri, applica guardrail e converte solo una proposta approvata in execution.
- Il trend following hourly resta il contesto MVP, non una formula unica: indicatori e capability sono interrogabili dagli agenti; il profilo strategico definisce domande, tool, evidenze e vincoli.
- Aggiornato `wiki/artifacts/piano-operativo-trading-agent.md` senza rimuovere contenuti non in conflitto.

## Sessione 2026-11-01 — Strategia MVP e state generico

- Luca ha corretto/confermato trend following su barre hourly, long-only, azioni USA, USD-only, swing trading.
- Implementato e verificato il primo contratto generico `analysis.strategy_state`: definizione strategia versionata con parametri, contesto mercato con feature/watermark, segnale, piano rischio e readiness; supporta future strategie senza fissare SMA o formule nella forma base.
- Verifica repository: **70 passed, 1 skipped**; Ruff passata. Documentazione nel repository: `docs/strategy-state.md`.
- Definita nella wiki la baseline strategica v0.1: hourly, breakout 20, EMA50, volume relativo 20, ATR14 stop 2x/trailing 3x, uscita EMA20 o stop, ingresso barra successiva, rischio 0.5% e cap posizione 10%; proposta da validare con backtest, non ancora codice di produzione.

## Sessione 2026-11-01 — Implementazione pipeline indicatori SMA

- Implementata nel repository la prima pipeline production-grade per SMA v1: `price_bars` + outbox nella stessa transazione, `indicator_values`, worker idempotente e rebuild deterministico.
- Migration SQLite 004: `indicator_values` con chiave `(symbol, interval, timestamp, indicator_name, parameters, formula_version)` e `outbox_events` con `event_key`, claim atomico, retry e `processed_at`.
- `SQLiteDashboardReadModel.sma()` legge solo derivati `ready`; il calcolo on-the-fly è fuori dal percorso production.
- Comando development: `uv run --env-file .env python -m scripts.materialize_indicators --database data/trading-agent.db --window 20`.
- Verifica repository: `59 passed, 1 skipped`; Ruff check/format attivi passati. Implementazione non estesa agli indicatori wiki RSI/MACD/ATR/Pivot perché formule e parametri MVP non sono ancora chiusi.
- Catalogo canonico: [[system/quant/quant-backtesting]].

## Sessione 2026-11-01 — Decisione sulla materializzazione dei derivati

- **Decisione consolidata di design:** raw normalizzati persistiti nella stessa transazione che determina il source watermark; evento/outbox dopo commit transazionale; worker incrementale idempotente.
- Il contratto `indicator_values` richiede provenance, source watermark, formula_version, parameters e status; il rebuild deve essere deterministico.
- Job schedulati solo per backfill, recovery e reconciliation. In production si leggono derivati `ready`; il calcolo on-the-fly resta fuori dal percorso production.
- **Implementazione:** non attestata. La pagina di dettaglio è [[system/data/db-access-performance]]; la decisione è registrata in [[system/foundation/decision-log]].

## Sessione 2026-11-01 — SMA collegata alla capability read-only

- Riferimento wiki applicato: DB centrale come source of truth; indicatori deterministici e pre-calcolati sono la direzione consolidata, ma la persistenza dei derivati richiede uno schema dedicato.
- Implementata la seam `SQLiteDashboardReadModel.sma(symbol, window, interval)`: legge le chiusure OHLCV persistite, usa `analysis.indicators.simple_moving_average` e restituisce timestamp finale + valore.
- Aggiunto `MarketDataRepository.history()` per concentrare la query ordinata nel repository; nessuna query SQLite nel chiamante e nessuna chiamata vendor.
- Verifica: test SMA dedicati e suite offline passati; capability read-only confermata senza introdurre ancora una tabella per indicatori derivati.
- Prossimo step coerente con la wiki: decidere e implementare eventualmente il compute-once-store degli indicatori con migrazione e provenance, prima di usarli come output persistente per agenti.

## Sessione 2026-11-01 — MemPalace persistente e verifica operativa

- Dichiarata la dipendenza runtime `mempalace>=3.11,<4` in `pyproject.toml` e `uv.lock`; `uv run mempalace --version` restituisce `3.11.0`.
- README aggiornato con palace condiviso, comandi di ricerca/verifica e procedura MCP.
- Palace verificato: 128.771 drawer, indice entro la flush-lag tolerance, MCP `Connected`.
- Pulizia storica non applicata: `sync` trova 93.254 drawer unresolved e li conserva; l’API MCP espone il basename `source_file`, non un path completo affidabile. Cancellare per basename sarebbe ambiguo e non sicuro.
- Reload: dopo commit/push, riavviare la sessione Claude Code o fare reload del plugin MCP; poi verificare `claude mcp get mempalace` e una ricerca semantica MCP.
- Dettaglio operativo: [[_meta/log]]

## Sessione 2026-11-01 — Ripristino Mempalace MCP

- Causa: l'eseguibile `/home/luca/trading-agent/.venv/bin/mempalace-mcp` non esisteva; venv e palace persistente erano presenti, ma il pacchetto `mempalace` mancava.
- Azione locale: installato `mempalace` (versione PyPI risolta `3.11.0`) nel venv esistente, senza modificare `pyproject.toml` o il codice del repository.
- Configurazione già corretta: `~/.claude.json` punta all'eseguibile ripristinato e a `/home/luca/.config/mempalace/palace`; il palace esiste con database Chroma/SQLite.
- Verifica: `mempalace-mcp --help`, avvio stdio locale con `--palace` e `claude mcp get mempalace` riusciti; ultimo stato `Connected`.
- Dettaglio operativo: [[_meta/log]]

## Sessione 2026-11-01 — Bridge Telegram project-scoped

- Implementato `trading-agent/telegram-claude/`: adapter Telegram con `python-telegram-bot`, SQLite per sessioni e invocazione di `claude-my-combo` nella root del progetto.
- Configurazione: `TELEGRAM_BOT_TOKEN` e `TELEGRAM_ALLOWED_USER_ID` in `~/.config/trading-agent/telegram.env`; token non committato.
- Comandi dedicati: new/sessions/resume/model/effort/goal/rewind/status/stop/help; default effort `high`; modelli ammessi `my-combo`, `gpt`, `gemini`.
- Verifica offline: suite completa `46 passed, 1 skipped`; prova Telegram reale non eseguita.
- Limiti correnti: `/stop` non interrompe subprocess; `/rewind` è inoltrato alla CLI; autocomplete argomenti non disponibile oltre al menu Bot API.
- Dettaglio: [[system/interface/telegram-claude-bridge]]

## Sessione 2026-11-01 — Baseline development e primo indicatore

- Convenzione development confermata: usare `uv run --env-file .env ...`; nessun `direnv`, auto-export shell o Docker aggiunto.
- Suite riallineata alla seam corrente `data.ingestion.ingest_ohlcv` / `to_stored_price_bar`; verifica: `51 passed, 1 skipped`.
- Capability read-only già coperta da `SQLiteDashboardReadModel`, che legge portfolio snapshot e latest market data senza duplicazione.
- Slice provider normalizzato → SQLite deduplicato → dashboard read model già verificata dai test offline.
- Aggiunto `analysis.indicators.simple_moving_average`, funzione pura su `Decimal`, con due test dedicati.
- Ruff check/format passati sui package attivi; il legacy `openbb-ui` resta escluso dai controlli globali.

## Sessione 2026-11-01 — Loader `.env` per sync portfolio

- Corretto `scripts/sync_portfolio.py` per caricare automaticamente `.env` dalla directory corrente o dalla root del progetto.
- Sono supportate le sole chiavi `ALPACA_API_KEY`, `ALPACA_SECRET_KEY` e `ALPACA_TRADING_URL`; le variabili già esportate nell'ambiente hanno precedenza.
- Test offline aggiunto in `tests/test_sync_portfolio.py`; verifica: 29 test pertinenti passati, Ruff check/format passati.
- Verifica reale read-only su `main`: `uv run python -m scripts.sync_portfolio --database data/trading-agent.db` → `Portfolio snapshot: inserted`.
- Commit su `main`: `934f670`; il database locale generato resta non tracciato.

## Sessione 2026-11-01 — Launcher dashboard locale

- Aggiunto nel repository codice `scripts/run_dashboard_dev.sh` e wrapper root `run_dashboard.sh`: dalla root si avvia tutto con `./run_dashboard.sh`; gestisce Ctrl+C e non avvia `openbb-ui`.
- Documentazione aggiornata in `README.md` e `docs/dashboard.md` con il comando breve.
- Verifiche: sintassi Bash e `git diff --check` passati; prova end-to-end non eseguita nel worktree perché mancano `frontend/node_modules` e il virtualenv ignorato. Installare con `npm ci --prefix frontend`; il launcher usa `.venv/bin/python`, poi `python3`.

## Sessione 2026-11-01 — Convenzioni test antirez / Redis / DS4

- Ricerca primaria consolidata in [[prior-art/libraries/redis-testing-practices]].
- Regole da applicare ai test: seam pubblico, expected indipendente, casi guidati dal failure mode, stati pass/skip/fail/incomplete distinti, fixture con provenienza, trace solo diagnostiche e misure riproducibili.
- Adattato `tests/data/test_yahoo_finance.py`: expected costruito con `PriceBar` pubblico invece di `bars[0].__class__`.
- Verifica: 1 test isolato passato; suite completa `42 passed, 1 skipped`; Ruff e `git diff --check` passati.

## Sessione 2026-10-31 — OpenBB yfinance operativo

- OpenBB 4.6.0 installato con `uv sync --extra openbb` nel worktree di configurazione.
- Prove reali riuscite: OHLCV e fundamentals AAPL via yfinance; serie GDP via FRED con 319 osservazioni; news yfinance ha restituito dati vuoti.
- `OpenBBProvider` espone `FundamentalMetrics` e `MacroObservation` oltre a `PriceBar`; 44 test passano.
- Fix e adapter sul branch `worktree-configure-openbb`, commit da consultare nel repository codice.

## Sessione 2026-10-31 — Convenzione Git e workspace

- Decisione Luca: il lavoro ordinario resta su `main` per il monitoraggio da VS Code. Worktree solo su richiesta o per modifiche radicali, sperimentali o incerte.
- Push su GitHub sempre; merge su `main` a cura di Luca; PR aperte dall'agente quando il lavoro è su branch separato.
- Convenzione completa: [[system/foundation/git-workflow]] e `docs/git-workflow.md` nel repository codice.

## Sessione 2026-10-31 — Workspace ripulito

- Rimosse dal repository codice le copie duplicate `code/` e `wiki/`.
- Stato canonico confermato: codice in `/home/luca/trading-agent/`, wiki in `/home/luca/trading-agent-wiki/`.
- Verificata la presenza dei file entry point della wiki e l'assenza delle due copie eliminate.

## Sessione 2026-10-31 — Convenzioni commenti Python

- Decisione Luca: adottare il metodo pragmatico ispirato ad antirez/Redis. Il codice spiega il cosa; i commenti spiegano perché, invarianti e vincoli non ovvi.
- Docstring brevi per interfacce pubbliche; commenti inline why-first per motivazioni, invarianti e vincoli degli adapter; commenti algoritmici soprattutto per ratio economiche, metriche di rischio, indicatori e backtest quando le feature entrano in vigore.
- Commenti temporali/storici solo per vincoli esterni attuali e verificabili, non come diario. Convenzione completa: [[system/foundation/python-commenting-conventions]].

## Sessione 2026-10-31 — MCP Mempalace

- Configurazione iniziale Docker superata: il server MCP utente in `/home/luca/.claude.json` usa ora `/home/luca/trading-agent/.venv/bin/mempalace-mcp --palace /home/luca/.config/mempalace/palace`.
- Verifica Python: MemPalace `3.11.0`, palace locale già indicizzato con **128.771 drawer**. Wing `trading_agent`: codice, documentazione, test, broker, storage, frontend e chat; wing `trading_agent_wiki`: raw, documentazione, planning e graphify output.
- Test contesto riusciti via CLI Python: la wiki restituisce `hot-cache.md`, `project-board.md` e `overview.md`; il repository restituisce decisioni MVP 2026-10-31 su SQLite, OpenBB/Alpaca, database, deduplicazione e dashboard.
- `claude mcp get mempalace` conferma il nuovo server Python connesso. I tool MCP già caricati in una sessione precedente possono mantenere il vecchio processo Docker fino al riavvio della sessione; la configurazione persistente è corretta.
- Pulizia Docker completata: rimossi i tre container Mempalace residui e l'immagine `ghcr.io/mempalace/mempalace` (~911 MiB di layer unici). Il volume Docker `mempalace-data` è stato conservato, ma non è usato dal server Python; il server attivo resta `/home/luca/trading-agent/.venv/bin/mempalace-mcp` con palace in `/home/luca/.config/mempalace/palace`.
- Dopo `/reload-plugins` il server ha dato `ENOENT` perché il venv non conteneva più `mempalace-mcp`. Il pacchetto `mempalace==3.11.0` è stato reinstallato solo nel venv (senza aggiungerlo a `pyproject.toml`); verificati executable, 128.771 drawer, ricerca contesto e `claude mcp get mempalace` → **Connected**.

## Sessione 2026-10-31 — Accelerazione MVP in quattro chat

- **Richiesta Luca**: guida operativa e avanzamento parallelo; lettura codice non è un gate. Filoni: vendor/schema e primo adapter, database, spiegazione OpenBB, dashboard.
- **Scelte delegate MVP**: SQLite se adeguato al singolo servizio writer; futura PostgreSQL/Timescale tramite repository/migrazioni senza portabilità automatica. Cache esclusa; persistenza/dedup/provenienza restano.
- **Frontend**: React + TypeScript + Vite/npm con backend Python e API applicative; parti non implementate non disponibili/demo. HMR, dati live e servizio persistente distinti.
- **Vendor**: contratti neutrali confermati; OpenBB è il primo vendor operativo dietro un adapter interno, con adapter diretti mantenuti come sostituti. Ricerca ufficiale Alpaca market-data completata; `AlpacaMarketDataProvider` implementa OHLCV storico equities con feed esplicito. Docker rimane requisito.
- **Layout codice**: merge consolidato su `main`; package applicativi spostati dalla gerarchia `src/trading_agent/` alla root (`data/`, `brokers/`, `storage/`, ecc.). 39 test focalizzati passati il 2026-10-31.
- **Coordinamento**: [[artifacts/mvp-parallel-work-2026-10-31]]. Sono decisioni/incarichi: nuove implementazioni, test e runtime devono ancora essere attestati. Execution e ordini fuori da questi incarichi.
- **Avanzamento ingestion**: `scripts/ingest_market_data.py` implementato nel worktree `worktree-market-data-ingestion`; test offline 42 passati e deduplicazione verificata con fake provider. Yahoo/Alpaca reali non ancora eseguiti; resta task opt-in con credenziali locali → [[artifacts/mvp-database-2026-10-31]].

## Sessione 2026-10-31 — Primo Broker read-only

- **Implementato** nel repository codice il contratto Broker conto/posizioni/ordini, modelli del progetto e adapter Alpaca paper. SDK ufficiale 0.44.0 e dipendenze bloccate.
- **Verifica**: 38 test offline focalizzati passati il 2026-10-31. Il test Paper read-only raggiunge `https://paper-api.alpaca.markets/v2` ma restituisce HTTP 401 `request is not authorized`; nessun ordine inviato. Le credenziali Paper nel `.env` vanno rigenerate/verificate localmente, mai in chat.
- **Luca ha un conto Alpaca**: predisposto `.env.example` e test opzionale di lettura; chiavi paper da configurare localmente, mai in chat.
- **Documentazione**: README, `docs/brokers.md` e architettura allineati; nessun nuovo commit/push.
- **Indicazione precedente, aggiornata dal piano sopra**: lettura dei tre file e prova paper restano utili, ma non sono gate per i filoni MVP; intent/execution/recovery restano separati.

## Sessione 2026-10-30 — Alberatura approvata, scaffolding e Docker

- Luca approva l'alberatura `src/trading_agent` e richiede deploy produzione con Docker; decisione in [[system/foundation/codebase-architecture#Alberatura approvata e requisito Docker — 2026-10-30]].
- Creati package per le dieci aree approvate, directory test, `pyproject.toml`, `.gitignore` e `.dockerignore`. Nessuna logica broker o runtime di trading ancora implementata.
- Docker è un requisito; Dockerfile, lock dipendenze e prova container restano da completare con il primo flusso eseguibile. Nessun deploy eseguito.
- Prossimo passo: definire e implementare il contratto Broker per lettura conto/posizioni/ordini. Modifiche locali senza commit/push.

## Sessione 2026-10-30 — Struttura, Broker e documentazione (fase precedente)

- **Priorità corrente Luca**: prima discutere struttura repository estremamente modulare, poi Broker e documentazione Alpaca; restare su passi leggibili e discutere il codice insieme.
- **Deleghe**: consulente `wiki_consultant` con fonti esclusivamente wiki, ricerca Alpaca su fonti ufficiali, agente documentazione con ricerca/installazione skill dedicate.
- **Proposta**: monolite modulare `src/trading_agent`, agenti separati dai workflow, analisi separate dai tool, broker intercambiabili. Bozza in `docs/architecture.md` del repo codice; ancora da discutere.
- **Primo slice candidato**: lettura conto/posizioni/ordini con fake offline e Alpaca paper; invio/recovery dopo. Nessuna nuova implementazione.
- **Documentazione**: creati README, `docs/architecture.md`, `docs/documentation.md` e ricerca Alpaca con fonti ufficiali; installate localmente `find-skills` e `readme-blueprint-generator`, preservate le 27 skill Matt Pocock. Routine di manutenzione in `AGENTS.md`; modifiche di questa fase non committate.

## Sessione 2026-10-30 — Ripartenza confermata e classi

- **Decisione Luca**: rimuovere la codebase precedente, conservare le skill di Matt Pocock e usarle per quanto possibile. Commit locale `88ca413`, working tree del codice pulita, nessun push.
- **Fonte recuperata**: [Notion — Projects → Trading Agent](https://www.notion.so/4012e441b0e581fcb942c109716dfb1f): Agent, Tool, Provider, Data Broker, Broker, documenti e Strategy; primi esempi concreti e test robusti.
- **Prossimo passo**: chiarire il significato di Provider e Data Broker, poi ideare insieme la prima slice infrastrutturale. Proposte non ancora approvate in [[system/foundation/codebase-architecture#Avvio per classi — 2026-10-30]].
- **Codice storico**: leggibile nella cronologia al commit `20bf209`; nessuna nuova classe implementata.

## Sessione 2026-10-30 — Collegamento workspace e consultazione wiki (precedente nella stessa sessione)

- **Workspace locale**: `/Users/luca/Documents/Projects/trading-agent` e `/Users/luca/Documents/Projects/trading-agent-wiki`, clonati rispettivamente da `cookkie03/trading-agent` e `cookkie03/trading-agent-wiki`, su `main` con tracking `origin/main`.
- **Istruzione di Luca**: per ogni richiesta sul progetto consultare prima la wiki, comprese le attività sulla codebase Python. Procedura in `AGENTS.md` dei due repository.
- **Contesto letto**: overview, taxonomy, board, piano operativo, architettura, confini codebase, MVP, stack, decisioni e policy di stato.
- **Punto aperto**: il repository scaricato contiene già codice Python precedente; il piano operativo richiede una ripartenza da zero. Il clone conserva quel codice; la strategia di ripartenza resta da definire, senza assumere il legacy come baseline verificata. Evidenze e limiti in [[system/foundation/implementation-status#Verifica workspace — 2026-10-30]].
- **Limiti**: nessuna esecuzione del sistema o suite di test; nessun commit o push in questa sessione. Le modifiche documentali sono locali.

## Sessione 2026-10-14 — Recupero della rilettura integrale

- **Esito**: ritrovato il registro della rilettura del 2026-07-13 in [[comment-resolution-2026-07-13]]; la board la marca completata. Il task originale non è stato individuato tra le conversazioni recenti o archiviate consultate.
- **Ambito registrato**: daily note dal 2026-06-06 al 2026-07-12 e tutte le annotazioni Obsidian `%%…%%` allora presenti in `wiki/`; i raw non sono stati modificati.

## Sessione 2026-09-02 — Piano Operativo Sviluppo & Risoluzione Git

- **Allineamento Git**: Configurato `core.filemode = false` per azzerare 623 falsi positivi di permessi dovuti al filesystem Synology Drive; verificata l'integrità del repo.
- **Skill Hermes Sbloccate**: Attivate `codebase-design`, `to-spec`, `to-tickets` in `software-development`, con `arxiv` e `competitor-news-monitor` per la ricerca.
- **Piano Operativo Integrato**: Creato [[artifacts/piano-operativo-trading-agent]], documento guida completo per lo sviluppo della codebase da zero con approccio TDD, architettura a imbuto (funnel), data layer OpenBB-first e orchestrazione LangGraph.
- **Project Board**: Aggiornata [[artifacts/project-board]] con i nuovi riferimenti di ricerca (incluso *OpenAlice*) e collegamento diretto al piano operativo.

## Sessione 2026-07-13 — Ingest editoriale integrale della rilettura

- **Input elaborati**: daily note dal 2026-06-06 al 2026-07-12 e tutte le annotazioni Obsidian `%%…%%` presenti nella wiki; le daily note/raw non sono state modificate.
- **Tracciabilità**: ogni annotazione è stata classificata e assorbita in [[comment-resolution-2026-07-13]]. Le annotazioni nascoste sono state rimosse dalle pagine operative; le impostazioni Kanban sono rimaste intatte.
- **Struttura**: `wiki/system/` è ora suddivisa in `foundation`, `data`, `tools`, `agents`, `orchestration`, `investment`, `execution`, `quant`, `interface`, `_reference`. Wikilink e index aggiornati. → [[system/foundation/wiki-reorganization]]
- **Policy fondamentale**: le pagine non attestano più implementazioni, branch, test o deploy del repository esterno; gli snapshot restano reference design. → [[system/foundation/implementation-status]]
- **Decisioni consolidate**: LangGraph + LangSmith; state annidato a campi fissi; MVP USD-only senza benchmark dinamico; analisi event-driven + health check periodico; OpenBB-first per catalogo e multi-vendor tramite wrapper. → [[system/foundation/decision-log]]
- **Nuovi artefatti**: [[system/data/data-vendors]], [[artifacts/tool-catalog.base]], [[comment-resolution-2026-07-13]].

## Stato del progetto nel vault

- **Design operativo**: [[system/foundation/architecture]] · [[system/foundation/mvp]] · [[system/foundation/stack]]
- **Board unica**: [[artifacts/project-board]]
- **Decisioni umane aperte**: ruolo Risk Analyst; confine Market/Sentiment; strategia MVP; revisione prompt/investment state; policy `next_check_date`; retention dati/documenti.
- **Ricerca non bloccante**: copertura vendor, fonti sentiment, optimizer/Black–Litterman, RAG+grafi, benchmark e UI evoluta.

## Nota LightRAG

La KB registrata `trading-agent-wiki` punta alla copia OneDrive ed è spenta; non è stata usata come fonte per questa sessione. Il vault iCloud letto direttamente resta la fonte affidabile.
