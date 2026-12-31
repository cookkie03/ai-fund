/** The text over the chart: the prices of the bar under the crosshair and the values of the indicators. */
import { useMemo, type ReactNode } from "react";
import { fmtPrice, fmtSigned, fmtVolume } from "@/lib/format";
import type { ReadAnswer } from "@/lib/runtime/client";
import { INDICATOR_COLORS } from "./chart-options";
import { INDICATORS, type IndicatorId } from "./chart-state";
import { cn } from "cn";

type LegendProps = {
  bars: ReadAnswer<"bars">;
  /** Time of the bar under the crosshair; null shows the last bar. */
  hover: number | null;
  indicators?: ReadAnswer<"indicators">;
  enabled: IndicatorId[];
  /** Where each indicator pane starts, to label it. */
  paneTops: { id: string; top: number }[];
  children?: ReactNode;
};

/** The price line at the top and one label per indicator pane. */
export function ChartLegend({ bars, hover, indicators, enabled, paneTops, children }: LegendProps) {
  const legend = useMemo(() => {
    if (!bars.length) return null;
    let i = hover === null ? bars.length - 1 : bars.findIndex((b) => b.time === hover);
    if (i < 0) i = bars.length - 1;
    const b = bars[i];
    const prev = bars[i - 1];
    const change = prev ? b.close - prev.close : null;
    const pct = prev ? (change! / prev.close) * 100 : null;
    const ind: { id: string; label: string; value: number | null | undefined; color: string }[] = [];
    if (indicators) {
      const j = indicators.series.indexOf(b.time);
      for (const spec of INDICATORS) {
        if (!enabled.includes(spec.id) || spec.placement !== "overlay") continue;
        ind.push({ id: spec.id, label: spec.label, value: j >= 0 ? indicators.indicators[spec.request]?.[j] : null, color: INDICATOR_COLORS[spec.id] });
      }
    }
    const paneValues: Record<string, string> = {};
    if (indicators) {
      const j = indicators.series.indexOf(b.time);
      /** The value of one indicator line at this bar. */
      const v = (n: string) => (j >= 0 ? indicators.indicators[n]?.[j] : null);
      paneValues.rsi14 = fmtPrice(v("rsi14"));
      paneValues.atr14 = fmtPrice(v("atr14"));
      paneValues.macd = `${fmtPrice(v("macd_line"))} ${fmtPrice(v("macd_signal"))} ${fmtSigned(v("macd_hist"))}`;
    }
    return { b, change, pct, ind, paneValues };
  }, [bars, hover, indicators, enabled]);

  return (
    <>
      {legend && (
        <div className="pointer-events-none absolute left-4 top-1 z-10 flex max-w-[calc(100%-90px)] flex-col gap-1 text-[11px] leading-4">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="text-[#5d606b]">ET</span>
            <span className="tabular-nums text-[#787b86]">
              O <span className={legend.b.close >= legend.b.open ? "text-[#26a69a]" : "text-[#ef5350]"}>{fmtPrice(legend.b.open)}</span>
            </span>
            <span className="tabular-nums text-[#787b86]">
              H <span className={legend.b.close >= legend.b.open ? "text-[#26a69a]" : "text-[#ef5350]"}>{fmtPrice(legend.b.high)}</span>
            </span>
            <span className="tabular-nums text-[#787b86]">
              L <span className={legend.b.close >= legend.b.open ? "text-[#26a69a]" : "text-[#ef5350]"}>{fmtPrice(legend.b.low)}</span>
            </span>
            <span className="tabular-nums text-[#787b86]">
              C <span className={legend.b.close >= legend.b.open ? "text-[#26a69a]" : "text-[#ef5350]"}>{fmtPrice(legend.b.close)}</span>
            </span>
            {legend.change !== null && (
              <span className={cn("tabular-nums", legend.change >= 0 ? "text-[#26a69a]" : "text-[#ef5350]")}>
                {fmtSigned(legend.change)} ({fmtSigned(legend.pct)}%)
              </span>
            )}
            <span className="tabular-nums text-[#787b86]">
              Vol <span className="text-[#b2b5be]">{fmtVolume(legend.b.volume)}</span>
            </span>
          </div>
          {legend.ind.length > 0 && (
            <div className="flex flex-wrap gap-x-3">
              {legend.ind.map((x) => (
                <span key={x.id} className="tabular-nums text-[#787b86]">
                  {x.label} <span style={{ color: x.color }}>{fmtPrice(x.value)}</span>
                </span>
              ))}
            </div>
          )}
          {children && <div className="pointer-events-auto mt-0.5">{children}</div>}
        </div>
      )}
      {legend &&
        paneTops.map((pt) => {
          const spec = INDICATORS.find((s) => s.id === pt.id);
          if (!spec) return null;
          return (
            <div key={pt.id} className="pointer-events-none absolute left-2.5 z-10 text-[11px] leading-4" style={{ top: pt.top }}>
              <span className="text-[#787b86]">{spec.label}</span>{" "}
              <span className="tabular-nums" style={{ color: INDICATOR_COLORS[pt.id === "macd" ? "macd_line" : pt.id] }}>
                {legend.paneValues[pt.id]}
              </span>
            </div>
          );
        })}
    </>
  );
}
