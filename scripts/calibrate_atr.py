"""Suggest the ATR distances of stop, target, trailing stop and price alerts from 1h bars. Changes no setting.

    uv run python scripts/calibrate_atr.py bars.json

The file maps each ticker to its closed 1h bars, about two years, oldest first:
{"AAPL": [["2024-12-23T14:30:00Z", open, high, low, close, volume], ...]}
Rules and limits: docs/research/alerts-and-atr-calibration.md, "Calibrating `k`".
"""

from __future__ import annotations

import argparse
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).parents[1]))

from analysis.indicators import average_true_range
from execution.order_draft import (
    DraftNotViable,
    OrderDraft,
    OrderDraftInputs,
    build_order_draft,
    default_k_entry,
)
from execution.trailing import TrailingState, next_trailing_stop

ATR_WINDOW = 14
CHOICE_SHARE = 0.7  # the values are chosen on the first 70% of the period
MIN_RISK_REWARD = Decimal("1.5")  # limit of the Risk Gate
MIN_TRADES = 30  # with fewer trades the average is mostly luck
ENTRY_WAIT_BARS = 7  # one session of 1h bars: an entry not filled ends at the next check of its ticker
ALERT_KS = [Decimal("1.5"), Decimal("2"), Decimal("2.5"), Decimal("3")]
STEP = Decimal("0.5")


class Bar(NamedTuple):
    time: datetime
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal


class Distances(NamedTuple):
    """One point of the grid; every value is a multiple of ATR."""

    stop: Decimal
    target: Decimal
    trail_start: Decimal
    trail_distance: Decimal


class Trade(NamedTuple):
    closed: datetime
    result: Decimal  # in R, multiples of the initial risk, costs included
    by_stop: bool


class Summary(NamedTuple):
    trades: int
    average: float
    drawdown: float
    stop_share: float


def steps(first: str, last: str) -> list[Decimal]:
    """Values from first to last, 0.5 apart: ``steps("1", "2")`` is 1, 1.5, 2."""
    values = [Decimal(first)]
    while values[-1] < Decimal(last):
        values.append(values[-1] + STEP)
    return values


GRID = [
    Distances(stop, target, trail_start, trail_distance)
    for stop in steps("1.5", "4")
    for target in steps("2", "6")
    if target / stop >= MIN_RISK_REWARD
    for trail_start in steps("1", "3")
    for trail_distance in steps("1", "3")
]


def read_bars(path: Path) -> dict[str, list[Bar]]:
    """Read and check the bars. Impossible prices, rare in vendor data, are skipped and counted; the rest is an error."""
    bars_by_ticker = {}
    for ticker, rows in json.loads(path.read_text()).items():
        bars = []
        skipped = 0
        for time, *numbers in rows:
            prices = [Decimal(str(number)) for number in numbers[:4]]
            bar = Bar(datetime.fromisoformat(time), *prices)
            if bar.time.tzinfo is None:
                raise ValueError(f"{ticker} {time}: the time has no time zone")
            if not 0 < bar.low <= min(bar.open, bar.close) <= max(bar.open, bar.close) <= bar.high:
                skipped += 1
                continue
            if bars and bar.time <= bars[-1].time:
                raise ValueError(f"{ticker} {time}: bars must go from the oldest to the newest")
            bars.append(bar)
        bars_by_ticker[ticker] = bars
        if skipped:
            print(f"{ticker}: {skipped} of {len(rows)} bars skipped, impossible prices")
    if not any(bars_by_ticker.values()):
        raise ValueError(f"No bars in {path}")
    return bars_by_ticker


def atr_by_bar(bars: list[Bar]) -> list[Decimal | None]:
    """ATR(14) known at the close of each bar; None while there are too few bars."""
    values = average_true_range(
        [bar.high for bar in bars], [bar.low for bar in bars], [bar.close for bar in bars], window=ATR_WINDOW
    )
    return [None] * (len(bars) - len(values)) + list(values)


def draft_at(ticker: str, bar: Bar, atr: Decimal | None, k: Distances, k_entry: Decimal) -> OrderDraft | None:
    """The buy the office would prepare at the close of a bar, or None when it cannot be made."""
    if not atr:
        return None
    try:
        # The result is measured in R, so the amount of money only has to be large enough for one share.
        return build_order_draft(
            OrderDraftInputs(
                symbol=ticker, side="buy", current_price=bar.close, atr=atr, equity=Decimal("100000000"),
                risk_fraction=Decimal("0.01"), k_entry=k_entry, k_stop=k.stop, k_tp=k.target,
            )
        )
    except DraftNotViable:
        return None


def walk_trade(
    bars: list[Bar], filled_at: int, draft: OrderDraft, atr: Decimal, k: Distances, cost: Decimal
) -> tuple[int, Trade] | None:
    """Follow a filled entry to its exit: (index of the exit bar, trade), or None if the bars end first."""
    state = TrailingState(
        entry=draft.entry, atr=atr, k_trail_act=k.trail_start, k_trail=k.trail_distance,
        active=False, highest=draft.entry, stop=draft.stop,
    )
    for index in range(filled_at, len(bars)):
        bar = bars[index]
        exit_price = None
        by_stop = bar.low <= state.stop
        if by_stop:
            # A bar that opens under the stop sells at its open. The entry bar opened before the entry.
            exit_price = min(state.stop, bar.open) if index > filled_at else state.stop
        elif bar.high >= draft.take_profit and index > filled_at:
            # In the entry bar the high may have come before the entry.
            exit_price = draft.take_profit
        if exit_price is not None:
            paid = cost * (draft.entry + exit_price)
            result = (exit_price - draft.entry - paid) / (draft.entry - draft.stop)
            return index, Trade(bar.time, result, by_stop)
        if bar.close > state.highest:  # only a new high can move the stop
            state = next_trailing_stop(state, bar.close).state
    return None


def simulate(ticker: str, bars: list[Bar], grid: list[Distances], k_entry: Decimal, cost: Decimal) -> list[list[Trade]]:
    """The trades of one ticker for each point of the grid, one position at a time as in the office."""
    atrs = atr_by_bar(bars)
    drafts: dict[tuple, OrderDraft | None] = {}  # the trailing values do not change the draft
    results = []
    for k in grid:
        trades = []
        index = 0
        while index < len(bars):
            key = (index, k.stop, k.target)
            if key not in drafts:
                drafts[key] = draft_at(ticker, bars[index], atrs[index], k, k_entry)
            draft = drafts[key]
            if draft is None:
                index += 1
                continue
            last_wait = min(index + ENTRY_WAIT_BARS, len(bars) - 1)
            filled_at = next((i for i in range(index + 1, last_wait + 1) if bars[i].low <= draft.entry), None)
            if filled_at is None:
                index += ENTRY_WAIT_BARS
                continue
            finished = walk_trade(bars, filled_at, draft, atrs[index], k, cost)
            if finished is None:
                break  # still open when the bars end: its result is unknown
            index, trade = finished
            trades.append(trade)
        results.append(trades)
    return results


def simulate_all(
    bars_by_ticker: dict[str, list[Bar]], grid: list[Distances], k_entry: Decimal, cost: Decimal
) -> dict[Distances, Summary]:
    """Simulate every ticker, one process each, and summarize every point of the grid."""
    count = len(bars_by_ticker)
    with ProcessPoolExecutor() as pool:
        per_ticker = list(
            pool.map(
                simulate, bars_by_ticker, bars_by_ticker.values(), [grid] * count, [k_entry] * count, [cost] * count
            )
        )
    return {
        k: summarize([trade for results in per_ticker for trade in results[position]])
        for position, k in enumerate(grid)
    }


def summarize(trades: list[Trade]) -> Summary:
    """Number of trades, average result, worst drawdown (both in R) and share of exits by stop."""
    if not trades:
        return Summary(0, 0.0, 0.0, 0.0)
    total = peak = drawdown = Decimal(0)
    for trade in sorted(trades, key=lambda trade: trade.closed):
        total += trade.result
        peak = max(peak, total)
        drawdown = max(drawdown, peak - total)
    by_stop = sum(trade.by_stop for trade in trades)
    return Summary(len(trades), float(total / len(trades)), float(drawdown), by_stop / len(trades))


def neighbours(k: Distances, results: dict[Distances, Summary]) -> list[Distances]:
    """The points of the grid one step away from k on a single value."""
    found = []
    for name, value in k._asdict().items():
        for near in (value - STEP, value + STEP):
            other = k._replace(**{name: near})
            if other in results:
                found.append(other)
    return found


def choose(results: dict[Distances, Summary]) -> Distances | None:
    """The centre of the best stable area: it and all its neighbours earn, and their average is the highest."""
    best, best_average = None, 0.0
    for k in results:
        area = [results[point] for point in [k, *neighbours(k, results)]]
        if any(point.average <= 0 or point.trades < MIN_TRADES for point in area):
            continue
        average = sum(point.average for point in area) / len(area)
        if average > best_average:
            best, best_average = k, average
    return best


def alerts_per_week(bars: list[Bar], cooldown_hours: float) -> dict[Decimal, float]:
    """Alerts a week for each atr_k, with the rule of PriceAlertJob: move from the previous session's close."""
    counts = dict.fromkeys(ALERT_KS, 0)
    last_alert: dict[Decimal, datetime] = {}
    atrs = atr_by_bar(bars)
    session_reference = None
    for index in range(1, len(bars)):
        bar, previous = bars[index], bars[index - 1]
        if bar.time.date() != previous.time.date():
            session_reference = previous.close
        atr = atrs[index]
        if session_reference is None or not atr:
            continue
        for k in ALERT_KS:
            if abs(bar.close - session_reference) < k * atr:
                continue
            last = last_alert.get(k)
            if last is None or (bar.time - last).total_seconds() >= cooldown_hours * 3600:
                counts[k] += 1
                last_alert[k] = bar.time
    weeks = (bars[-1].time - bars[0].time).total_seconds() / (7 * 24 * 3600) if len(bars) > 1 else 0
    return {k: count / weeks if weeks else 0.0 for k, count in counts.items()}


def row(k: Distances, result: Summary) -> str:
    """One line of the result table."""
    return (
        f"{k.stop:>6} {k.target:>6} {k.trail_start:>11} {k.trail_distance:>14} "
        f"{result.trades:>7} {result.average:>+9.3f} {result.drawdown:>10.1f} {result.stop_share:>9.0%}"
    )


HEADER = "k_stop   k_tp trail_start trail_distance  trades average_R drawdown_R stop_exits"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("bars", type=Path, help="JSON file with the 1h bars")
    parser.add_argument("--k-entry", type=Decimal, default=default_k_entry(0.5), help="entry distance (default %(default)s)")
    parser.add_argument(
        "--cost-bps", type=Decimal, default=Decimal(5),
        help="spread and slippage for each side, in hundredths of a percent (default %(default)s)",
    )
    parser.add_argument("--cooldown-hours", type=float, default=3.0, help="pause between alerts (default %(default)s)")
    parser.add_argument("--rows", type=int, default=20, help="rows of the table, best average first (default %(default)s)")
    args = parser.parse_args()

    bars_by_ticker = read_bars(args.bars)
    first = min(bars[0].time for bars in bars_by_ticker.values() if bars)
    last = max(bars[-1].time for bars in bars_by_ticker.values() if bars)
    split = first + (last - first) * CHOICE_SHARE
    choice = {ticker: [bar for bar in bars if bar.time < split] for ticker, bars in bars_by_ticker.items()}
    check = {ticker: [bar for bar in bars if bar.time >= split] for ticker, bars in bars_by_ticker.items()}
    cost = args.cost_bps / 10_000

    results = simulate_all(choice, GRID, args.k_entry, cost)
    print(f"{len(bars_by_ticker)} tickers, {len(GRID)} combinations, values chosen on {first:%Y-%m-%d} - {split:%Y-%m-%d}")
    print(HEADER)
    for k in sorted(results, key=lambda k: results[k].average, reverse=True)[: args.rows]:
        print(row(k, results[k]))

    chosen = choose(results)
    if chosen is None:
        print("\nNo stable area earns: keep the current values. The entries have no edge and changing k will not help.")
    else:
        confirmed = simulate_all(check, [chosen], args.k_entry, cost)[chosen]
        print(f"\nCentre of the best stable area, then the same values on {split:%Y-%m-%d} - {last:%Y-%m-%d}:")
        print(HEADER)
        print(row(chosen, results[chosen]))
        print(row(chosen, confirmed))
        if confirmed.average > 0:
            print(
                f"\nSuggested: k_stop {chosen.stop}, k_tp {chosen.target}, "
                f"trailing start {chosen.trail_start}, trailing distance {chosen.trail_distance}"
                "\nThey are multiples of the 1h ATR: do not apply them while order drafts use the daily ATR."
            )
        else:
            print("\nThe last part of the period does not confirm them: keep the current values.")

    print("\nPrice-move alerts per week. Choose the atr_k that fits the analysis budget.")
    print("ticker   " + "".join(f"{f'k={k}':>8}" for k in ALERT_KS))
    for ticker, bars in bars_by_ticker.items():
        weekly = alerts_per_week(bars, args.cooldown_hours)
        print(f"{ticker:<9}" + "".join(f"{weekly[k]:>8.2f}" for k in ALERT_KS))


if __name__ == "__main__":
    main()
