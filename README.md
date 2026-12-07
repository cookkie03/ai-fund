# Trading Agent

Un "ufficio di agenti di trading" per azioni USA: sei agenti pari (Portfolio Manager, Market, Sentiment, Technical, Fundamental e Risk Analyst) ragionano tramite messaggi in chat, ciascuno richiamato da uno Scheduled task. Gli LLM propongono e discutono; bozza dell'ordine, Risk Gate, trailing stop ed esecuzione sono calcoli deterministici testati. Il broker è Alpaca (il deployment attuale usa un conto paper); la spec è in [`.scratch/agent-mvp/spec.md`](.scratch/agent-mvp/spec.md).

Flusso di un ciclo su un ticker: Scheduled task → il PM scrive ai quattro Analyst → gli Analyst rispondono (e il Risk Analyst calibra `k_entry`/`risk_fraction`) → il codice calcola la bozza dell'ordine → il PM la accetta o rimanda (`defer`) → il Risk Gate può solo bloccare → ordine bracket (limit + take profit + stop) su Alpaca, in automatico o dopo approvazione manuale. Ogni decisione programma un controllo futuro.

## Demo statica

Demo pubblica: <https://cookkie03.github.io/ai-fund/>

La demo del cockpit usa esclusivamente dati sintetici e non si collega al Runtime, al broker o a servizi di trading. Le interazioni sono simulate; il pulsante di reset ripristina i dati iniziali. Non utilizzare la demo per decisioni finanziarie.

Per costruirla e provarla localmente:

```bash
cd frontend
npm ci
npm run build:demo
npm run preview:demo
```

Apri `http://127.0.0.1:4173/ai-fund/`; la navigazione usa URL con hash, condivisibili anche ricaricando la pagina. La build demo è l'unica con base path `/ai-fund/`: `npm run build` continua a produrre il cockpit normale.

Il workflow `.github/workflows/pages.yml` pubblica la build statica su GitHub Pages a ogni push su `main` o con avvio manuale. La prima volta imposta in **Settings → Pages → Build and deployment → Source** l'opzione **GitHub Actions**; il workflow non modifica le impostazioni della repository. La build demo viene verificata anche dalla CI a ogni pull request.

## Requisiti

- Python 3.12 e [`uv`](https://docs.astral.sh/uv/); Docker con Compose per la produzione.
- Un endpoint LLM compatibile OpenAI, per esempio OpenRouter (`https://openrouter.ai/api/v1`), indicato con `LLM_BASE_URL`.
- Un conto Alpaca (endpoint e chiavi API: `ALPACA_TRADING_URL`, `ALPACA_API_KEY`, `ALPACA_SECRET_KEY`).

## Configurazione

Copia il template delle variabili d'ambiente:

```bash
cp .env.example .env
```

I segreti stanno solo nel file `.env` (mai committato, mai nel TOML):

| Variabile | Uso |
|---|---|
| `ALPACA_API_KEY`, `ALPACA_SECRET_KEY` | Obbligatorie: broker, portafoglio e news Alpaca. |
| `ALPACA_TRADING_URL` | Obbligatorio: endpoint di trading Alpaca (paper o live); il conto usato è quello a cui puntano URL e chiavi. |
| `LLM_BASE_URL` | Obbligatorio: endpoint LLM OpenAI-compatibile (es. `https://openrouter.ai/api/v1`). |
| `LLM_API_KEY` | Obbligatorio: chiave API per l'endpoint LLM. |
| `LLM_MODEL` | Facoltativa: sovrascrive il modello di ogni agente. |
| `TRADING_AGENT_DB` | Percorso del DB SQLite; default `data/trading-agent.db`. |

Le impostazioni per i vendor dati (`data.vendor.prices`, `data.vendor.fundamentals`, `data.vendor.news`, `data.vendor.calendar`) si configurano dal cockpit e si salvano nel DB (section `dati`, apply `restart`); i default usano OpenBB con `yfinance` per prezzi e fondamentali.

Le impostazioni non segrete sono in [`config/office.toml`](config/office.toml):

- `approval_mode`: `"auto"` invia subito l'ordine al broker, `"manual"` lo mette in coda finché non lo approvi con `orders approve`.
- `max_parallel`, `[budgets]` (limiti di messaggi per ciclo), `[schedule]` (orari NY), `[retention]` (conservazione dati) e `db_size_alert_mb`.
- `[limits]`: i limiti del Risk Gate (rischio per trade 1%, posizione 10%, settore 30%, cassa minima 5%, R:R minimo 1,5, embargo utili 2 giorni).
- `[agents.*]`: endpoint, modello, `effort` e `api_key_env` di ciascun agente.

Controlla configurazione e credenziali con `uv run trading-agent config check`.

I prompt degli agenti sono in [`prompts/`](prompts/) (un file Markdown per agente, versionato; l'hash finisce nel registro di ogni chiamata LLM). Sono bozze marcate "DRAFT per la revisione di Luca": rileggili e correggili.

## Uso in locale (Sviluppo)

### 1. Avvio rapido con un solo comando (Issue #11)

Per avviare insieme il backend Runtime e il frontend Cockpit con log coordinati e shutdown pulito su `Ctrl+C`:

```bash
./scripts/dev.sh
```

Il cockpit sarà raggiungibile su `http://127.0.0.1:5174` con proxy trasparente verso il Runtime.

### 2. Avvio manuale dei singoli componenti

Se preferisci terminali dedicati:

```bash
# Terminale 1: Backend Runtime
uv sync
uv run trading-agent config check
uv run trading-agent run

# Terminale 2: Frontend Cockpit
cd frontend && npm install && npm run dev
```

Un Runtime serve un solo account broker. Variabili utili:

- `TRADING_AGENT_ACCOUNT_LABEL`: etichetta dell'account, mostrata da `/v1/health` (default `default`).
- `TRADING_AGENT_DB`: percorso del DB, uno per account.
- `TRADING_AGENT_API_PORT`: porta dell'API, una per account (default `8765`).
- `TRADING_AGENT_RUNTIME_URL`: Runtime a cui si collega la CLI.

API per i client (CLI, cockpit, Telegram): `docs/dashboard.md`.

In un altro terminale (i comandi CLI operano come client sottile via HTTP contro il Runtime):

```bash
uv run trading-agent task AAPL --reason "Valuta un ingresso long"   # accoda un ciclo manuale
uv run trading-agent cycles list                # cicli e loro esito
uv run trading-agent chat show portfolio_manager AAPL    # conversazione del PM sul ticker
uv run trading-agent state show AAPL            # stato condiviso (analisi, coefficienti, bozza)
uv run trading-agent orders list                # ordini e stato
uv run trading-agent orders approve <id>        # con approval_mode = "manual"
uv run trading-agent orders reject <id>
uv run trading-agent orders sync                # allinea gli ordini allo stato del broker
uv run trading-agent trades list                # trade aperti/chiusi (trailing stop)
uv run trading-agent portfolio sync             # equity, cassa, posizioni da Alpaca
uv run trading-agent watchlist --help           # gestione della watchlist
uv run trading-agent inbox                      # avvisi: rischio, budget, errori, dimensione DB
uv run trading-agent say portfolio_manager AAPL "testo"   # scrivi tu a un agente
uv run trading-agent halt                       # ferma tutto e cancella gli ordini aperti
uv run trading-agent resume
```

Ogni sottocomando ha `--help`.

## Produzione con Docker Compose

Un solo container: il motore serve anche il cockpit.

```bash
docker compose up -d --build
```

Poi apri `http://localhost:3000` (o la porta di `COCKPIT_PUBLIC_PORT`, legata a `127.0.0.1` sull'host). Al primo avvio il cockpit chiede di creare la password; dopo, chiede di accedere.

- **Dati**: tutto nel volume Docker `trading-agent-data`, montato su `/data` (`trading-agent.db`, `control.db`, segreti, token interno, una cartella `accounts/` con un DB SQLite per conto).
- **Accesso**: password con sessione nel browser (cookie HttpOnly, SameSite=Strict, Secure dietro HTTPS). Nel DB c'è solo l'hash.
- **Configurazione dei conti**: i conti si configurano dal browser in **Settings → Accounts** (broker, endpoint LLM, credenziali vendor). Non è necessario un `.env` per ogni conto: un solo container, un solo processo.
- **`.env` e primo avvio**: il `.env` (o le variabili d'ambiente) viene letto **una sola volta**, al primo avvio, solo per adottare l'eventuale `trading-agent.db` esistente come conto "Principale" (vedi [ADR 0007 punto 10, emendato](docs/adr/0007-zero-config-multi-conto.md)). Dopo la migrazione l'ambiente non viene più letto per quei valori.
- **Password dimenticata**: crea un file vuoto `reset-password` nel volume e riavvia; il cockpit chiede una password nuova.
  ```bash
  docker compose exec engine touch /data/reset-password && docker compose restart engine
  ```
- **CLI**: usa un token interno generato al primo avvio in `/data/internal-token`; non va configurato.
- **Healthcheck**: `GET /healthz`, senza autenticazione.
- Ogni conto ha il suo database (`/data/accounts/<id>/office.db`), il suo lock, il suo broker e i suoi endpoint LLM; il supervisore (`runtime/supervisor.py`) tiene un `Runtime` per conto e le API per-conto sono sotto `/acct/{id}/v1/…` (oltre alle rotte legacy `/v1/…` che puntano al primo conto in esecuzione).

Per eseguire comandi CLI dentro il container:

```bash
docker compose exec -T engine uv run --no-sync trading-agent <comando>
```

## Test

```bash
uv run pytest -q                                                       # suite offline (broker, LLM e dati finti)
uv run pytest tests/integration/test_office_smoke.py --alpaca-paper -m integration -q -s   # opt-in: LLM veri, broker finto
```

Lo smoke test richiede `LLM_API_KEY` e legge dati live con `OFFICE_SMOKE_LIVE_DATA=1`. Lint: `uv run ruff check execution tools workflows storage bootstrap.py interface agents data analysis`.

## Struttura

| Cartella | Contenuto |
|---|---|
| `workflows/` | Motore (`Office`), ciclo (`CycleRunner`), scheduling, calendario di mercato |
| `agents/` | Backend LLM sostituibile (OpenAI-compatibile) e backend finto per i test |
| `tools/` | Ambiente degli agenti: tool per ruolo, schemi Pydantic |
| `execution/` | Bozza dell'ordine, Risk Gate, flusso ordini, trade manager, trailing |
| `storage/` | DB SQLite (WAL), registro LLM/tool, retention |
| `data/` | Cache dati DB-first e provider (Yahoo, Alpaca news, OpenBB) |
| `analysis/` | Indicatori tecnici (SMA, EMA, RSI, MACD, ATR, pivot) |
| `interface/` | CLI `trading-agent` |
| `config/` | Impostazioni (`office.toml`) |
| `prompts/` | System prompt degli agenti |
| `docs/` | [Architettura](docs/architecture.md) e ricerca |

`frontend/`, `openbb-ui/` e `telegram-claude/` sono app separate non collegate al motore.

## Avvertenze

- È un sistema sperimentale. Opera sul conto a cui puntano `ALPACA_TRADING_URL` e le chiavi, senza distinguere tra conto paper e reale; prima di usarlo con capitale vero rivedi prompt e limiti del Risk Gate.
- Gli LLM possono sbagliare: il Risk Gate blocca solo ciò che viola i limiti numerici, non valuta la qualità della tesi.
- Ogni ciclo reale consuma token dell'endpoint LLM (tipicamente 30 s – 4 min per ticker).
