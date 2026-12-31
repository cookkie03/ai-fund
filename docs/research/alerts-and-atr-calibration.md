# Bar-close alerts: verified behavior, limits and ATR calibration

Status: 2026-12-22, issue #21. Requirements: wiki, `system/orchestration/trigger-engine.md` ("Alert e trailing a chiusura barra").

## Verified offline

| Behavior | Test |
|---|---|
| The price job runs at every bar close of the session (1h: 10:30 … 15:30 and 16:00 New York), not "one hour after the last run"; weekends are skipped | `test_price_job_runs_at_each_bar_close_of_the_session`, `test_price_job_skips_the_weekend_and_follows_the_configured_timeframe` |
| Bars are requested again at each close; if the vendor is down, that ticker is skipped and works again at the next close | `test_price_alert_fetches_the_bars_at_each_close_and_recovers_after_an_outage` |
| A bar still forming is ignored; the last bar of the session is evaluated | `test_price_alert_ignores_the_bar_still_forming`, `test_price_alert_evaluates_the_last_bar_of_the_session` |
| Four conditions (move from the previous session's close, volume, level, gap) make one alert | `test_price_alert_*_condition`, `test_price_alert_multiple_conditions_merge_one_alert` |
| The cooldown is read from the DB, survives a restart and ends after the configured hours | `test_price_alert_cooldown_ends_after_the_configured_hours` |
| Earnings alerts only for held positions and future dates | `test_earnings_alert_*`, `test_earnings_already_published_raise_no_alert` |
| After a dropped websocket, including the reconnections alpaca-py makes on its own, missed fills are applied and health tells the truth | `test_fill_missed_while_disconnected_is_applied_after_the_library_reconnects` |
| The trailing stop moves at the broker first and is retried after an error | `tests/runtime/test_trailing_wiring.py` |

Bar alert tests are in `tests/test_auto_alerts.py`, the websocket one in `tests/runtime/test_stream_robustness.py`.

## Known limits

- **Time zone of Yahoo's intraday bars.** Fixed in `data/providers/openbb.py`: they arrive in New York time without a zone and are now stored in UTC. Bars stored before the fix may still be wrong; step 1 of the calibration shows it.
- **Market holidays and half days** are not known: on a holiday the job evaluates the last stored bars.
- **Level of a deferred thesis.** The decision also asks for an alert near the entry proposed in a deferral. Only open trades have levels today: `proposals` does not store the proposed entry.
- **Trailing** follows the broker's price at each portfolio sync (15 s), finer than the bar close of the original decision.

## Calibrating `k` — to run on Luca's machine

Not run: it needs real 1h bars. The current values come from daily bars or from judgement.

| Coefficient | Now | Where |
|---|---|---|
| Entry distance `k_entry` | 1.0 → 0.2 as conviction grows | `server/src/execution/order-draft.ts` |
| Stop `k_stop` and target `k_tp` | `DEFAULT_K_STOP`, `DEFAULT_K_TP` | `server/src/execution/order-draft.ts` |
| Trailing start and distance | 1.5 and 1.0 | `server/src/execution/trailing.ts` |
| Alert `atr_k`, `gap_g`, `level_distance_d` | 2.0, 1.0, 0.5 | Settings → Alerts |

1. **Check the data first.** On a copy of the office DB, run
   `sqlite3 office-copy.db "SELECT ts, c, v FROM prices_ohlcv WHERE symbol='AAPL' AND interval='1h' ORDER BY ts DESC LIMIT 8"`.
   In winter the bars of one session must read 14:30Z … 20:30Z. If they read 09:30Z … 15:30Z, fix the time zone before going on.
2. **Collect the bars.** Take the watchlist's 1h bars for the longest period Yahoo serves (about two years) with `OpenBBProvider.get_ohlcv_history(symbol, start, end, interval="1h")`. Save them outside the operational DB:

   ```bash
   mkdir -p var
   uv run python - <<'EOF'
   import json
   from datetime import UTC, datetime, timedelta
   from data.providers.openbb import OpenBBProvider

   tickers = "AAPL MSFT".split()  # your watchlist
   end = datetime.now(UTC) - timedelta(days=1)
   provider, bars = OpenBBProvider(), {}
   for ticker in tickers:
       history = provider.get_ohlcv_history(ticker, end - timedelta(days=720), end, interval="1h")
       bars[ticker] = [
           [b.timestamp.isoformat(), str(b.open), str(b.high), str(b.low), str(b.close), str(b.volume)] for b in history
       ]
       print(ticker, len(history), "bars")
   with open("var/bars-1h.json", "w") as file:
       json.dump(bars, file)
   EOF
   ```
3. **Split by date.** Choose the values on the first 70% of the period and use the last 30% only once, at the end.
4. **Simulate.** For each bar, build a draft with `buildOrderDraft` at the closed bar's price and ATR(14). The entry fills only if a later bar's low reaches it. Then walk the bars: stop first when one bar touches both stop and target, target next, `nextTrailingStop` on the bar's close. Subtract the spread and slippage expected on the account.
5. **Compare a small grid.** `k_stop` 1.5–4, `k_tp` 2–6, trailing start 1–3, trailing distance 1–3, step 0.5; skip pairs under the 1.5 risk/reward limit of the Risk Gate. For each: number of trades, average result in R (multiples of the initial risk), worst drawdown in R, share of exits by stop.
6. **Choose a stable area,** not the single best point: its neighbours must be positive too, and the last 30% must confirm the sign. If nothing passes, the entries have no edge and changing `k` will not help.
7. **Alerts.** Count how many alerts per ticker per week each `atr_k` (1.5, 2, 2.5, 3) would have raised, and choose the value that fits the analysis budget.

`(cd server && npm run --silent calibrate-atr -- ../var/bars-1h.json) | tee var/calibration.txt` does steps 3 to 7 (`--help` lists the options). It reads only that file, prints the report and changes no setting. The file maps each ticker to its closed 1h bars, oldest first: `{"AAPL": [["2024-12-23T14:30:00Z", open, high, low, close, volume], ...]}`. Choices the steps leave open:

- one position per ticker at a time; an entry waits 7 bars, one session, as when the next check of the ticker is the day after; then a new draft is made;
- the entry distance is 0.6 (`--k-entry`), the cost 5 hundredths of a percent for each side (`--cost-bps`);
- in the bar of the entry only the stop can be hit, and a bar that opens under the stop sells at its open;
- a combination needs at least 30 trades; among the stable areas the one with the best average wins;
- alerts count only the move from the previous session's close, with the cooldown of the settings.

A good result is a line "Suggested: …" where both rows above it have a positive `average_R`, the second (the last 30%) is not much lower than the first, and both have at least 30 trades. "Keep the current values" is a valid answer too, not an error: these entries gave no reason to change.

**The suggested values are multiples of the 1h ATR.** Order drafts still use the ATR of daily bars (`tools/drafting.py`), which is larger: do not apply the values before the drafts use 1h bars too.

These entries are not the agents' real entries, so the result calibrates distances and says nothing about the agents' skill.

## Other checks to run there

- Leave the engine running for one session, then read `SELECT payload FROM events WHERE type='job.ran' AND subject='job:alert_price' ORDER BY id DESC LIMIT 8`: runs must fall at 10:30 … 16:00 New York.
- With the engine connected to the **paper** account, cut the network for a minute: health must show the stream disconnected, then connected, and an order filled in that minute must appear as filled in the cockpit.
