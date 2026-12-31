/** Draws the chosen indicators: averages on the price, the others each in its own pane. */
import {
  HistogramSeries, LineSeries, LineStyle, type IChartApi, type ISeriesApi, type SeriesType, type UTCTimestamp,
} from "lightweight-charts";
import type { ReadAnswer } from "@/lib/runtime/client";
import { TV, withAlpha } from "./chart-colors";
import { INDICATOR_COLORS, look } from "./chart-options";
import { INDICATORS, type IndicatorId } from "./chart-state";

/** Adds the series to the chart, keeps them in `shown`, and returns the ids of the panes from top to bottom. */
export function addIndicators(
  chart: IChartApi,
  indicators: ReadAnswer<"indicators">,
  enabled: IndicatorId[],
  shown: Map<string, ISeriesApi<SeriesType>>,
): string[] {
  const times = indicators.series;
  /** The points of one line; a time without a value leaves a gap. */
  const line = (name: string) =>
    (indicators.indicators[name] ?? []).map((v, i) => (v === null || v === undefined ? { time: times[i] as UTCTimestamp } : { time: times[i] as UTCTimestamp, value: v }));

  let pane = 1;
  const tops: string[] = [];
  for (const spec of INDICATORS) {
    if (!enabled.includes(spec.id)) continue;
    if (spec.placement === "overlay") {
      const s = chart.addSeries(LineSeries, { color: INDICATOR_COLORS[spec.id], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerRadius: 3 }, 0);
      s.setData(line(spec.request));
      shown.set(spec.id, s);
      continue;
    }
    const idx = pane++;
    tops.push(spec.id);
    if (spec.id === "macd") {
      const hist = chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, idx);
      hist.setData(
        (indicators.indicators.macd_hist ?? []).map((v, i) =>
          v === null ? { time: times[i] as UTCTimestamp } : { time: times[i] as UTCTimestamp, value: v, color: withAlpha(v >= 0 ? TV.up : TV.down, 0.55) },
        ),
      );
      const l = chart.addSeries(LineSeries, { color: INDICATOR_COLORS.macd_line, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, idx);
      l.setData(line("macd_line"));
      const sg = chart.addSeries(LineSeries, { color: INDICATOR_COLORS.macd_signal, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }, idx);
      sg.setData(line("macd_signal"));
      shown.set("macd_hist", hist);
      shown.set("macd_line", l);
      shown.set("macd_signal", sg);
    } else {
      const s = chart.addSeries(LineSeries, { color: INDICATOR_COLORS[spec.id], lineWidth: 1, priceLineVisible: false, lastValueVisible: true }, idx);
      s.setData(line(spec.request));
      if (spec.id === "rsi14") {
        if (look.rsiGuides) for (const level of [70, 30]) s.createPriceLine({ price: level, color: withAlpha(TV.fgSubtle, 0.3), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
        s.priceScale().applyOptions({ autoScale: false, scaleMargins: { top: 0.1, bottom: 0.1 } });
        s.applyOptions({ autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) });
      }
      shown.set(spec.id, s);
    }
  }
  const panes = chart.panes();
  panes[0]?.setStretchFactor(3);
  for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(panes.length > 3 ? 0.8 : 1);
  return tops;
}
