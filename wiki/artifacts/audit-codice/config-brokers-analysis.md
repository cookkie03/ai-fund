---
title: "Audit del codice: config, brokers, analysis, bootstrap"
type: artifact
tags:
  - trading-agent
  - codebase-design
  - learning
created: 2026-12-22
updated: 2026-12-22
status: active
confidence: high
related:
  - "[[system/foundation/codebase-architecture]]"
  - "[[system/foundation/decision-log]]"
---

# Audit del codice: config, brokers, analysis, bootstrap

Risposte ai commenti che hai lasciato nel codice (commit `bdef914`, `03edd62`, `d9e914f`). Nel codice trovi ogni domanda in inglese (`# Q (Luca)`) con la risposta breve sotto (`# A`). Qui c'è la versione lunga.

## Come leggere `env: Mapping[str, str]`

*File: `config/env.py`, funzione `env_value`.*

`Mapping` significa «una cosa che si legge come un dizionario». `Mapping[str, str]` è quindi un dizionario con nomi e valori di testo:

```python
env = {"AI_FUND_API_PORT": "9000", "LLM_MODEL": "gpt-x"}
```

Non è il file `.env`. Il file `.env` è solo uno dei modi per riempire un dizionario così.

```python
env_value("AI_FUND_API_PORT", env)                 # "9000": letto dal dizionario che passo io
env_value("AI_FUND_API_PORT", {}, default="8765")  # "8765": non c'è, quindi usa il default
env_value("AI_FUND_API_PORT")                      # legge le variabili del processo (os.environ)
```

**Perché non leggere sempre `os.environ`?** Perché nello stesso processo girano più conti, ognuno con chiavi diverse. `os.environ` è uno solo per tutto il processo; un dizionario per conto li tiene separati. In più, un test può passare un dizionario finto.

## Le chiavi Alpaca vengono dal database?

*File: `brokers/alpaca.py`, funzione `get_alpaca_credentials`.*

Sì, e la funzione è ancora utile. Il percorso è questo:

1. Inserisci le chiavi nel browser: finiscono cifrate in `control.db`.
2. All'avvio del conto, `account_env_mapping` (`storage/account_env.py`) le decifra e le mette in un dizionario: `{"ALPACA_API_KEY": "...", ...}`.
3. Quel dizionario è l'`env` che arriva a `get_alpaca_credentials`, che controlla se le chiavi ci sono tutte.

Nessun file è necessario. Le variabili del processo sono solo il ripiego per i comandi lanciati a mano.

## Una funzione dell'adapter Alpaca, riga per riga

*File: `brokers/alpaca.py`, funzione `_order`.*

**L'adapter è un peso inutile?** No. Alpaca descrive un ordine a modo suo; Interactive Brokers lo farà in un altro. L'adapter è il traduttore: a sinistra la lingua di Alpaca, a destra la nostra (`Order` in `brokers/models.py`). Senza traduttore, la lingua di Alpaca entrerebbe in tutto il progetto.

Alpaca ci manda più o meno questo:

```python
id=UUID("61e6..."), symbol="AAPL", side=OrderSide.BUY, qty="10", filled_qty="0",
limit_price="150.25", submitted_at=2026-12-21 10:00-05:00, legs=[stop, take_profit]
```

`_order` lo trasforma così:

| Riga | Cosa fa | Perché |
|---|---|---|
| `id=str(order.id)` | trasforma l'identificativo in testo | nel database salviamo testo, non il tipo `UUID` |
| `symbol=order.symbol` | copia | è già testo |
| `side=order.side.value if order.side else None` | prende `"buy"` da `OrderSide.BUY` | `OrderSide` è un tipo di Alpaca; `if ... else None` serve perché il campo può mancare |
| `status=order.status.value` | stessa cosa, senza `if` | uno stato deve esserci sempre: se manca, è un errore |
| `quantity=_optional_decimal(order.qty)` | `"10"` diventa `Decimal("10")`; se manca resta `None` | con i soldi si usa `Decimal`: con `float`, `0.1 + 0.2` fa `0.30000000000000004` |
| `filled_quantity=_decimal(order.filled_qty)` | come sopra, ma obbligatorio | se Alpaca non dice quanto è stato eseguito, meglio fermarsi che inventare 0 |
| `limit_price=_optional_decimal(...)` | prezzo oppure `None` | un ordine a mercato non ha un prezzo limite |
| `submitted_at=_utc(order.submitted_at)` | `10:00` di New York diventa `15:00` UTC | tutti gli orari nel database hanno lo stesso fuso; un orario senza fuso viene rifiutato |
| `legs=tuple(_order(leg) for leg in order.legs or ())` | traduce anche gli ordini figli | un ordine bracket contiene stop e take profit, che sono a loro volta ordini: la funzione richiama se stessa. `or ()` vuol dire «se non ci sono figli, usa una lista vuota» |

Chi la chiama è `get_orders`, dentro `with _translate_errors():`. Quel `with` fa la stessa traduzione per gli errori: qualunque errore di Alpaca o di rete diventa un nostro `BrokerError` con un motivo leggibile, per esempio `rate_limit`.

## Perché `brokers/interface.py` ha solo letture

È voluto. Ci sono due contratti separati:

| Contratto | File | Cosa permette | Chi lo riceve |
|---|---|---|---|
| `Broker` (e il gemello `BrokerReader`) | `brokers/interface.py`, `tools/protocols.py` | leggere conto, posizioni, ordini | agenti, cockpit |
| `BracketBroker` | `execution/order_types.py` | inviare, modificare, annullare ordini | flusso ordini (dopo il Risk Gate) e gestione degli stop |

Così un agente non può inviare un ordine nemmeno per errore: l'oggetto che riceve non ha quel metodo.

## `OrderQuery` non serve a fare ordini

*File: `brokers/models.py`.* È il **filtro per leggere** gli ordini:

```python
broker.get_orders(OrderQuery(status="all", symbols=("AAPL",), limit=50))
# «dammi gli ultimi 50 ordini su AAPL, aperti e chiusi»
```

Per creare un ordine si usa invece `OrderDraft` (`execution/order_draft.py`). Dove potrebbe stare `OrderQuery`:

| Posizione | Pro | Contro |
|---|---|---|
| `brokers/models.py` (oggi) | vicino a `Order`; vale per ogni broker | il nome può far pensare all'invio di ordini |
| `brokers/interface.py` | accanto al metodo che lo usa | mescola il contratto con i dati |
| `brokers/alpaca.py` | meno file da aprire | il secondo broker dovrebbe importare Alpaca |
| `execution/` | vicino al resto degli ordini | `brokers` dipenderebbe da `execution`: la direzione vietata dall'architettura |

## A cosa serve `SETTINGS_SCHEMA`

*File: `config/settings_store.py`.* È l'elenco delle impostazioni che puoi cambiare dal cockpit. Una riga:

```python
"max_parallel": {"type": "int", "min": 1, "max": 32, "apply": "live", "label": "Maximum concurrency", ...}
```

Si usa in due momenti:

1. **Quando apri Settings**: `runtime/reads/settings.py` legge lo schema e la pagina disegna un campo per riga, con etichetta e limiti.
2. **Quando salvi**: `validate_partial` usa `type`, `min`, `max` e `options` per rifiutare i valori sbagliati.

`apply` dice quando vale la modifica: `live` subito, `restart` al riavvio del conto.

**Le righe `retention`** dicono per quanti giorni ogni dato resta completo. Con `hourly_bars_days = 90`, dopo 90 giorni le barre orarie diventano giornaliere. Le barre giornaliere diventano settimanali, le settimanali mensili; notizie e log LLM perdono il testo lungo ma tengono il riassunto (`storage/retention.py`).

## `partial` e `validate_partial`

`partial` è l'insieme delle **sole** impostazioni che stai cambiando. Arriva dal pulsante Salva della pagina Settings, con il comando `update_settings`.

```python
store.validate_partial({"max_parallel": "4"})
# -> {"max_parallel": 4}            il testo "4" diventa il numero 4

store.validate_partial({"max_parallel": 99, "nope": 1})
# -> errore con DUE motivi: 99 sopra il massimo (32), impostazione sconosciuta: nope
```

Serve a fermare un valore sbagliato **prima** del database. Se anche un solo valore è sbagliato non si salva niente.

Le altre funzioni della classe:

- `preview`: mostra cosa cambierebbe, senza salvare.
- `update`: salva una nuova versione, con autore e motivo.
- `restore`: riporta una versione vecchia copiandola in una nuova; la storia non si cancella mai.

Durante l'audit ho trovato due buchi, ora chiusi: i numeri decimali (per esempio `alerts.price.atr_k`) e gli orari (per esempio `25:99`) non venivano controllati.

## Dove vivono i dati locali

*File: `config/paths.py`.* Nella cartella del repository: `var/`, ignorata da Git. Prima dipendeva dalla cartella da cui lanciavi il comando; ora è sempre quella del repository. Se hai già dati in `data/`, restano lì. In Docker vale il volume `/data`.

## Barre e periodi sono due cose diverse

*File: `config/defaults.py`, `BAR_TIMEFRAMES`; `analysis/portfolio_metrics.py`, `PERIODS`.*

- **Barra** (timeframe): quanto tempo riassume una candela. Ora: 1m, 5m, 15m, 30m, 1h, 1d, 1w.
- **Periodo**: quanta storia guardi. Ora: 1D, 1W, 1M, 3M, 6M, YTD, 1Y, 5Y, ALL.

«YTD» o «5Y» non possono essere barre: sono periodi. Non ho aggiunto la barra mensile, perché la pulizia dei dati vecchi salva le barre mensili con lo stesso nome (`1m`) di quelle da un minuto: va corretto prima quello. La barra da 4 ore non è offerta dal vendor attuale (yfinance via OpenBB).

## `bootstrap.py`: serve tutta questa struttura?

La tua impressione è giusta a metà.

**Cosa serve.** `build_office` è l'unico posto che sceglie i pezzi veri (database, LLM, dati, broker) e li collega. Gli altri file ricevono i pezzi già pronti, quindi si possono provare con pezzi finti.

**Cosa è di troppo.** `build_test_office` è codice per i test dentro un file di produzione, e ripete una parte del montaggio. Starebbe meglio in `tests/`. Lo importano circa 40 file di test: conviene spostarlo in una PR a parte, quando le altre sessioni hanno finito.

**Perché solo Alpaca.** È l'unico broker scritto finora. `_connect_broker` restituisce i due contratti generali visti sopra: il secondo broker si sceglie lì e `build_office` non cambia.

### Dove il codice presume ancora Alpaca

Da sistemare quando arriverà Interactive Brokers (issue #62):

| Posto | Cosa presume |
|---|---|
| `bootstrap.py`, `_connect_broker` | costruisce sempre Alpaca; il tipo di broker del conto non arriva fin qui |
| `runtime/core.py`, `Runtime.from_settings` | chiavi Alpaca e stream `AlpacaTradeUpdateStream` |
| `runtime/broker_stream.py` | unico stream di aggiornamenti ordini |
| `storage/account_env.py`, `storage/control.py`, `storage/secrets.py` | nomi `ALPACA_*` per le chiavi di qualunque conto |
| `runtime/api/accounts.py` | ogni conto nuovo nasce con tipo `"alpaca"` |
| `runtime/api/account_checks.py`, `runtime/settings_handlers.py`, `runtime/commands.py` | la prova di connessione usa Alpaca |
| `runtime/supervisor.py` | ogni broker ha indirizzo, chiave e segreto; IBKR usa un gateway |
| `execution/broker_adapters.py` | `get_order`, `find_by_client_id` e `get_open_orders` restituiscono oggetti dell'SDK Alpaca, non il nostro `Order` |
| `execution/order_submission.py`, `execution/order_approvals.py` | Alpaca accetta ordini DAY a mercato chiuso |
| `data/market_data_setup.py`, `runtime/news_job.py` | notizie Alpaca con le chiavi del broker |
| `frontend/src/app/settings/accounts.tsx` | modulo del conto pensato per Alpaca |

## Le altre richieste

| Commento | Esito |
|---|---|
| Embargo earnings a 0, scelto dall'utente | Fatto. 0 significa spento; si cambia da Portfolio → Risk limits. L'embargo **non aveva mai funzionato**: nessuno passava la data degli earnings al Risk Gate. Ora sì: con una data nota blocca l'acquisto; se nessuna data esiste (per esempio un ETF) lo permette e scrive un avviso; se la lettura **fallisce** lo blocca, perché «non lo so» non vuol dire «non c'è» (`execution/earnings_embargo.py`) |
| Gli altri limiti modificabili | Lo erano già, dalla stessa pagina |
| Togliere `legacy_name` | Fatto: i nomi `TRADING_AGENT_*` non si leggono più e il comando `trading-agent` non esiste più (si usa `ai-fund`). File del database e volume Docker non cambiano nome. Migrazione in ADR 0009 |
| Valori di default «curiosi» (`my-combo`, `localhost`) | Tolti. Un agente senza configurazione usa il modello del conto |
| `config/settings.py` incomprensibile | Eliminato con i suoi test: nessun altro lo usava |
| Orari e giorni di borsa, più mercati insieme | Issue #84 |
| Dati live al posto degli scaricamenti periodici | Issue #85. Nota sui nomi: chiedere ogni tot minuti si chiama *polling*; il «tunnel sempre aperto» che descrivi si chiama *streaming* |
| Indicatori creati dall'utente e dagli agenti | Già nella issue #44 |

**Un difetto trovato lungo la strada.** Gli agenti lasciati sul modello «default» chiamavano davvero un modello di nome `default`, senza indirizzo. Solo il Bridge usava quello giusto. Ora tutti usano il modello del conto.

## Decisioni di Luca (2026-12-22)

1. Embargo attivo e nessuna data nota: l'acquisto è permesso, con un avviso nel log.
2. Effort: ticker agent e analisti restano `medium`; `high` vale per gli agenti senza un valore esplicito.
3. `config/settings.py`: eliminato.
4. Comando `trading-agent`: eliminato.
