# HANDOFF: messa in produzione locale (Debian)

> Data: 2026-12-06 · Branch: `claude/production-readiness` (da `main` @ `ab60a97`)
> Obiettivo: produzione seria dello stack su questa macchina Debian, raggiungibile su
> `https://fund.tail0f7f67.ts.net` (solo tailnet).

## Decisioni prese dall'utente (non rimetterle in discussione)

- `approval_mode = "auto"` resta così: gli ordini vanno al broker senza conferma.
- Il software **non distingue paper e live**: opera sul conto a cui puntano `ALPACA_TRADING_URL`
  e le chiavi. Oggi il `.env` punta a un conto paper.
- **OmniRoute è dismesso.** Il provider LLM è un endpoint OpenAI-compatibile generico; in
  produzione si usa OpenRouter.
- Orchestrazione: il lavoro di implementazione si delega a OpenCode (skill `opencode-delegate`).
  `omniroute/my-combo` non è più disponibile; funziona `kilo/kilo-auto/free`, con fallback
  `openrouter/openrouter/free`.

## Fatto e verificato

Commit sul branch:
1. `2caeaf3`: provider LLM generico (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` facoltativa;
   test di connessione `omniroute` → `llm`) e broker agnostico (`ALPACA_TRADING_URL`
   obbligatoria, passata ad alpaca-py via `url_override`; `AlpacaOrders`, `OrderRequest`,
   `OrderSubmission`).
2. `14fdb59`: stack Docker funzionante. L'engine richiede `TRADING_AGENT_API_TOKEN`,
   l'healthcheck lo invia, nginx lo inietta lato server su `/v1/`
   (`frontend/nginx.conf.template`). Tolta la rete `omniroute_default`. README e
   `.env.example` riscritti, tolto il consiglio su `manual`, eliminato `HANDOFF-deploy.md`.

Verifiche eseguite:
- 522 test unitari verdi (`.venv/bin/python -m pytest -m "not integration" -q`); build frontend
  normale e demo ok.
- `docker compose up -d --build`: engine *healthy*, cockpit attivo. Senza token l'API dà 401;
  attraverso il cockpit `/v1/health` dà 200 e lo stream SSE `/v1/events` funziona.
  `trading-agent config check` dentro il container dà "no issues found".
  `broker_stream_connected: true`.

## Stato del `.env` (locale, mai committato)

- Contiene `LLM_BASE_URL` (OpenRouter), `LLM_API_KEY`, `LLM_MODEL=openrouter/free`, le chiavi
  Alpaca e `ALPACA_TRADING_URL`.
- Aggiunte in questa sessione: `TRADING_AGENT_API_TOKEN` (generato) e `COCKPIT_PUBLIC_PORT=4318`.
- Le vecchie righe OmniRoute sono commentate. Copia di sicurezza fatta prima della modifica:
  `/tmp/claude-1000/s/410258716350/scratchpad/env.bak` (temporanea).

## Bloccanti aperti

1. **OpenRouter rifiuta le chiamate (404).** Con `openrouter/free` tutti i 10 endpoint vengono
   esclusi dalle impostazioni privacy dell'account: "ZDR violation (account settings)" e
   "(guardrail)". L'utente deve scegliere tra:
   - allentare il vincolo Zero Data Retention su <https://openrouter.ai/settings/privacy>;
   - impostare in `LLM_MODEL` (o per agente in `config/office.toml`) un modello con endpoint ZDR.

   Finché resta così gli agenti non possono ragionare.
2. **`fund.tail0f7f67.ts.net` non è stato verificato da un altro dispositivo.** `tailscale serve
   status` mostra `svc:fund → http://127.0.0.1:4318`, e il cockpit ora ascolta su quella porta
   (`COCKPIT_PUBLIC_PORT=4318`). Da questo host i nomi dei servizi Tailscale (`fund`,
   `appflowy`, …) non si risolvono, quindi va provato da un altro dispositivo della tailnet.

## Prossimi passi verso la produzione

1. Risolvere il bloccante OpenRouter, poi ripetere la prova LLM nel container:
   `docker compose exec engine uv run --no-sync trading-agent config check` e lo smoke test
   (`tests/integration/test_office_smoke.py`, vedi README).
2. Aprire `https://fund.tail0f7f67.ts.net` da un altro dispositivo e controllare che cockpit,
   eventi live e impostazioni funzionino.
3. Collaudo completo sul conto attuale (issue #22): un ciclo intero ticker → ordine bracket.
4. **Backup automatici** del volume `trading-agent-data`. Esiste già `storage/backup.py`, ma
   niente lo esegue: serve un timer systemd o cron sull'host.
5. **Avvisi** se l'engine si ferma o diventa unhealthy (issue #31: email/Telegram).
6. Avvio al boot: Docker ha `restart: unless-stopped`; verificare che il servizio docker sia
   abilitato.
7. Funzionalità ancora aperte: #14 (cockpit sul Runtime reale), #21 (alert e trailing a
   chiusura barra), #20 (contratti agenti); prompt in `prompts/` ancora "DRAFT".
8. Pulizia: chiudere le issue #10, #11, #15 se l'utente è d'accordo; ruff segnala 2 errori
   preesistenti in `storage/office_db.py` (righe 1973, 1985).

## Note pratiche

- Nel `.venv` lo script `pytest` punta al vecchio percorso `ai-fund.staging`: usare
  `.venv/bin/python -m pytest`, oppure ricreare il venv.
- `skills-lock.json` e `.playwright-mcp/` hanno modifiche locali non legate a questo lavoro,
  lasciate fuori dai commit.
- Comandi utili:
  ```bash
  docker compose up -d --build
  docker compose ps
  docker compose logs -f engine
  curl -s http://127.0.0.1:4318/v1/health
  ```
