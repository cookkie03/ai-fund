"""The ATR calibration on synthetic bars whose answer is known in advance."""

from __future__ import annotations

import json
import sys
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest

from scripts import calibrate_atr
from scripts.calibrate_atr import Bar, Distances, Summary, Trade

START = datetime(2025, 1, 6, 14, 30, tzinfo=UTC)
K = Distances(stop=Decimal(2), target=Decimal(3), trail_start=Decimal(3), trail_distance=Decimal(3))
NO_COST = Decimal(0)


def bar(index: int, open_: float, high: float, low: float, close: float) -> Bar:
    return Bar(START + timedelta(hours=index), *(Decimal(str(value)) for value in (open_, high, low, close)))


def flat(count: int) -> list[Bar]:
    """Bars at 100 with a range of 2, so ATR is 2."""
    return [bar(index, 100, 101, 99, 100) for index in range(count)]


def trades_after(*later: tuple[float, float, float, float], k: Distances = K, cost: Decimal = NO_COST) -> list[Trade]:
    """Trades when these bars follow 15 flat ones. The buy is drafted at 100: stop 96, target 106."""
    bars = flat(15) + [bar(15 + index, *values) for index, values in enumerate(later)]
    return calibrate_atr.simulate("AAPL", bars, [k], Decimal(0), cost)[0]


def test_target_pays_the_ratio_between_target_and_stop():
    trades = trades_after((100, 101, 99, 100), (100, 107, 100, 106))
    assert [(trade.result, trade.by_stop) for trade in trades] == [(Decimal("1.5"), False)]


def test_stop_comes_first_when_one_bar_touches_both():
    trades = trades_after((100, 101, 99, 100), (100, 107, 95, 100))
    assert (trades[0].result, trades[0].by_stop) == (Decimal(-1), True)


def test_a_bar_opening_under_the_stop_sells_at_its_open():
    assert trades_after((100, 101, 99, 100), (92, 93, 91, 92))[0].result == Decimal(-2)


def test_the_high_of_the_entry_bar_does_not_reach_the_target():
    assert trades_after((100, 107, 99, 100)) == []


def test_costs_are_paid_on_both_sides():
    trades = trades_after((100, 101, 99, 100), (100, 107, 100, 106), cost=Decimal("0.01"))
    assert trades[0].result == (Decimal(6) - Decimal("2.06")) / Decimal(4)


def test_the_trailing_stop_follows_the_close():
    # The close at 105 passes 100 + 1·ATR: the stop rises to 105 - 1·ATR = 103.
    k = K._replace(trail_start=Decimal(1), trail_distance=Decimal(1))
    trades = trades_after((100, 101, 99, 100), (100, 105, 100, 105), (105, 105, 102, 102), k=k)
    assert (trades[0].result, trades[0].by_stop) == (Decimal("0.75"), True)


def test_an_entry_never_reached_makes_no_trade():
    bars = flat(15) + [bar(15 + index, 110, 111, 109, 110) for index in range(5)]
    assert calibrate_atr.simulate("AAPL", bars, [K], Decimal(1), NO_COST) == [[]]


def test_the_grid_keeps_the_risk_reward_limit_of_the_risk_gate():
    assert all(k.target / k.stop >= Decimal("1.5") for k in calibrate_atr.GRID)
    assert K in calibrate_atr.GRID and K._replace(target=Decimal("2.5")) not in calibrate_atr.GRID


def test_summary_measures_the_worst_drawdown_in_order_of_time():
    results = [1, -1, -1, 2]
    trades = [Trade(START + timedelta(days=day), Decimal(result), result < 0) for day, result in enumerate(results)]
    assert calibrate_atr.summarize(trades[::-1]) == Summary(4, 0.25, 2.0, 0.5)


def test_the_choice_is_a_stable_area_not_the_best_single_point():
    results = {k: Summary(100, 0.1, 1.0, 0.5) for k in calibrate_atr.GRID}
    lonely = Distances(Decimal(2), Decimal(5), Decimal(2), Decimal(2))
    results[lonely] = Summary(100, 9.0, 1.0, 0.5)
    results[lonely._replace(target=Decimal("5.5"))] = Summary(100, -0.1, 1.0, 0.5)
    stable = Distances(Decimal("1.5"), Decimal(3), Decimal(1), Decimal(1))
    results[stable] = Summary(100, 0.5, 1.0, 0.5)

    chosen = calibrate_atr.choose(results)

    assert chosen != lonely
    assert all(results[point].average > 0 for point in calibrate_atr.neighbours(chosen, results))


def test_nothing_is_chosen_when_no_area_earns_or_trades_are_too_few():
    assert calibrate_atr.choose({k: Summary(100, -0.1, 1.0, 0.5) for k in calibrate_atr.GRID}) is None
    assert calibrate_atr.choose({k: Summary(5, 0.5, 1.0, 0.5) for k in calibrate_atr.GRID}) is None


def test_alerts_count_moves_from_the_previous_session_close():
    day_two = [
        bar._replace(time=bar.time + timedelta(days=6))
        for bar in [bar(15, 100, 105.5, 100, 105), bar(16, 105, 106, 104, 105), bar(20, 105, 106, 104, 105)]
    ]
    bars = flat(9) + [b._replace(time=b.time + timedelta(days=1) - timedelta(hours=9)) for b in flat(18)[9:]] + day_two
    weeks = (bars[-1].time - bars[0].time).total_seconds() / (7 * 24 * 3600)

    weekly = calibrate_atr.alerts_per_week(bars, cooldown_hours=3)

    # A move of 5 with ATR about 2.2: over 1.5 and 2 ATR, under 2.5. The second bar is in the pause.
    assert weekly[Decimal("3")] == 0
    assert weekly[Decimal("1.5")] == pytest.approx(2 / weeks)


@pytest.mark.parametrize(
    ("rows", "message"),
    [
        ([["2025-01-06T14:30:00", 1, 1, 1, 1, 1]], "no time zone"),
        ([["2025-01-06T14:30:00Z", 1, 1, 1, 1, 1]] * 2, "oldest to the newest"),
        ([], "No bars"),
    ],
)
def test_wrong_bars_are_refused(tmp_path, rows, message):
    path = tmp_path / "bars.json"
    path.write_text(json.dumps({"AAPL": rows}))
    with pytest.raises(ValueError, match=message):
        calibrate_atr.read_bars(path)


def test_bars_with_impossible_prices_are_skipped_and_counted(tmp_path, capsys):
    path = tmp_path / "bars.json"
    good, low_over_high = ["2025-01-06T14:30:00Z", 1, 1, 1, 1, 1], ["2025-01-06T15:30:00Z", 1, 1, 2, 1, 1]
    path.write_text(json.dumps({"AAPL": [good, low_over_high]}))
    assert len(calibrate_atr.read_bars(path)["AAPL"]) == 1
    assert "AAPL: 1 of 2 bars skipped" in capsys.readouterr().out


def _run(tmp_path, monkeypatch, capsys, drift: float) -> str:
    """Run the whole script on a price that moves by ``drift`` every bar, inside a range of 2."""
    rows = []
    price = 1000.0
    for index in range(1500):
        close = price + drift
        high, low = max(price, close) + 1, min(price, close) - 1
        rows.append([(START + timedelta(hours=index)).isoformat(), price, high, low, close, 1000])
        price = close
    path = tmp_path / "bars.json"
    path.write_text(json.dumps({"AAPL": rows}))
    grid = [k for k in calibrate_atr.GRID if k.stop <= 2 and k.target <= 4 and k.trail_start <= 2]
    monkeypatch.setattr(calibrate_atr, "GRID", grid)
    monkeypatch.setattr(sys, "argv", ["calibrate_atr.py", str(path), "--k-entry", "0.2"])
    calibrate_atr.main()
    return capsys.readouterr().out


def test_a_rising_price_suggests_values_and_a_falling_one_does_not(tmp_path, monkeypatch, capsys):
    assert "Suggested: k_stop" in _run(tmp_path, monkeypatch, capsys, drift=0.4)
    assert "keep the current values" in _run(tmp_path, monkeypatch, capsys, drift=-0.4)
