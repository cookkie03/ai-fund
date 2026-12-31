/** How the chart looks: its stroke and spacing choices, its colours and its date and price formats. */
import {
  ColorType, CrosshairMode, LineStyle, TickMarkType, type ChartOptions, type DeepPartial, type Time,
} from "lightweight-charts";
import { TV, withAlpha } from "./chart-colors";

/**
 * The chart's look (Legend): no grid, thin solid strokes, monogram-only labels on the canvas
 * (the text lives in the Drawings tab), quiet order marks and volume, so the candles lead.
 */
export const look = {
  grid: "none" as "full" | "horz" | "none",
  gridAlpha: 0,
  crosshair: LineStyle.Solid,
  drawingWidth: 1.5,
  dashedLevels: false,
  fullLabels: false,
  markStyle: LineStyle.Solid,
  markAlpha: 0.5,
  volumeAlpha: 0.12,
  rsiGuides: true,
  barSpacing: 8,
  priceScaleBorder: false,
};
/** A New York date formatter. */
const ny = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...opts });
const fTime = ny({ hour: "2-digit", minute: "2-digit" });
const fDay = ny({ day: "numeric", month: "short" });
const fMonth = ny({ month: "short" });
const fYear = ny({ year: "numeric" });
const fFull = ny({ weekday: "short", day: "2-digit", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" });
const fFullDay = ny({ weekday: "short", day: "2-digit", month: "short", year: "numeric" });
const priceFmt = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: "always" });

export const INDICATOR_COLORS: Record<string, string> = {
  ema20: "#ebb25f",
  sma50: "#b093e5",
  rsi14: "#ba9cef",
  atr14: "#5ecad7",
  macd_line: "#5ca9f9",
  macd_signal: "#ebb25f",
};

/** The options of a new chart; `timeframe` tells which one is shown when a time is written. */
export function chartOptions(timeframe: () => string): DeepPartial<ChartOptions> {
  const p = TV;
  return {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: p.ground },
      textColor: p.fgSubtle,
      fontFamily: "'Inter Variable', ui-sans-serif, system-ui, sans-serif",
      fontSize: 11,
      attributionLogo: true,
      panes: { separatorColor: p.line, separatorHoverColor: withAlpha(p.accent, 0.25), enableResize: true },
    },
    grid: {
      vertLines: { color: withAlpha(p.line, look.gridAlpha), visible: look.grid === "full" },
      horzLines: { color: withAlpha(p.line, look.gridAlpha), visible: look.grid !== "none" },
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: withAlpha(p.fgSubtle, look.crosshair === LineStyle.Solid ? 0.45 : 1), width: 1, style: look.crosshair, labelBackgroundColor: p.raised },
      horzLine: { color: withAlpha(p.fgSubtle, look.crosshair === LineStyle.Solid ? 0.45 : 1), width: 1, style: look.crosshair, labelBackgroundColor: p.raised },
    },
    rightPriceScale: { borderColor: p.line, borderVisible: look.priceScaleBorder, scaleMargins: { top: 0.08, bottom: 0.2 } },
    timeScale: { borderColor: p.line, borderVisible: look.priceScaleBorder, rightOffset: 6, barSpacing: look.barSpacing, minBarSpacing: 2, timeVisible: true, secondsVisible: false,
      /** The label of a tick on the time axis, in New York time. */
      tickMarkFormatter: (t: Time, type: TickMarkType) => {
        if (typeof t !== "number") return String(t);
        const d = new Date(t * 1000);
        if (type === TickMarkType.Year) return fYear.format(d);
        if (type === TickMarkType.Month) return fMonth.format(d);
        if (type === TickMarkType.DayOfMonth) return fDay.format(d);
        return fTime.format(d);
      },
    },
    localization: {
      locale: "en-US",
      /** A price on the axis, with two decimals. */
      priceFormatter: (v: number) => priceFmt.format(v),
      /** The time under the crosshair; daily and weekly bars have no hour. */
      timeFormatter: (t: Time) => (typeof t === "number" ? (["1d", "1w"].includes(timeframe()) ? fFullDay : fFull).format(new Date(t * 1000)) : String(t)),
    },
    handleScale: { axisPressedMouseMove: { time: true, price: true } },
  };
}
