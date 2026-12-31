/** The candle chart with its indicators, drawings and order levels, on top of lightweight-charts. */
import {
  CandlestickSeries,
  HistogramSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LogicalRange,
  type MouseEventParams,
  type SeriesType,
  type UTCTimestamp,
} from "lightweight-charts";
import { DrawingManager, type Drawing, type DrawingKind } from "lightweight-charts-drawing";
import { useCallback, useEffect, useRef, useState } from "react";
import { chartAuthor, TV, withAlpha } from "./chart-colors";
import { addIndicators } from "./chart-indicators";
import { ChartLegend } from "./chart-legend";
import { chartOptions, look } from "./chart-options";
import { pointCount, type ChartDrawing, type IndicatorId } from "./chart-state";
import type { ReadAnswer } from "@/lib/runtime/client";
import { cn } from "cn";

export type PriceMark = { id: string; price: number; title: string; tone: "entry" | "tp" | "sl" | "pending" | "trail" };

export type ChartViewProps = {
  symbol: string;
  timeframe: string;
  bars: ReadAnswer<"bars">;
  indicators?: ReadAnswer<"indicators">;
  enabled: IndicatorId[];
  drawings: ChartDrawing[];
  hiddenAuthors: string[];
  highlightAuthor: string | null;
  focusDrawing: { id: string; nonce: number } | null;
  marks: PriceMark[];
  tool: DrawingKind | null;
  interactive: boolean;
  onToolChange: (kind: DrawingKind | null) => void;
  onCreate: (d: Pick<ChartDrawing, "id" | "kind" | "points">) => void;
  onUpdate: (d: Pick<ChartDrawing, "id" | "kind" | "points">) => void;
  onRemove: (id: string) => void;
  className?: string;
  children?: React.ReactNode;
};

/** What to do on the chart while a drawing tool is chosen. */
function toolHintFor(kind: DrawingKind | null): string | null {
  if (!kind) return null;
  const n = pointCount(kind);
  return n === 1 ? "Click on the chart to place it · Esc cancels" : `Click ${n} points on the chart · Esc cancels`;
}

/** The chart itself. It keeps the library objects in refs and updates them when the props change. */
export function ChartView(props: ChartViewProps) {
  const { symbol, timeframe, bars, indicators, enabled, drawings, hiddenAuthors, highlightAuthor, focusDrawing, marks, tool, interactive } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candlesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const indicatorSeries = useRef(new Map<string, ISeriesApi<SeriesType>>());
  const managerRef = useRef<DrawingManager | null>(null);
  const applying = useRef(false);
  const pendingUpdates = useRef(new Map<string, Drawing>());
  const priceLines = useRef<IPriceLine[]>([]);
  const loadedKey = useRef<string | null>(null);
  const cbRef = useRef(props);
  cbRef.current = props;

  const [hover, setHover] = useState<number | null>(null);
  const [paneTops, setPaneTops] = useState<{ id: string; top: number }[]>([]);
  const paneIdsRef = useRef<string[]>([]);
  /** Finds where each indicator pane starts. */
  const measurePanes = useCallback(() => {
    const chart = chartRef.current;
    const ids = paneIdsRef.current;
    if (!chart || !ids.length) return;
    let y = 0;
    const out: { id: string; top: number }[] = [];
    chart.panes().forEach((pn, i) => {
      if (i > 0 && ids[i - 1]) out.push({ id: ids[i - 1], top: y + 4 });
      y += pn.getHeight() + 1;
    });
    setPaneTops((prev) => (prev.length === out.length && prev.every((p, i) => p.id === out[i].id && p.top === out[i].top) ? prev : out));
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const ro = new ResizeObserver(() => requestAnimationFrame(measurePanes));
    ro.observe(host);
    return () => ro.disconnect();
  }, [measurePanes]);

  const intraday = timeframe !== "1d" && timeframe !== "1w";

  // ---- create once -------------------------------------------------------------------------
  useEffect(() => {
    const host = hostRef.current!;
    const p = TV;
    const chart = createChart(host, chartOptions(() => cbRef.current.timeframe));

    const candles = chart.addSeries(CandlestickSeries, {
      upColor: p.up,
      downColor: p.down,
      borderUpColor: p.up,
      borderDownColor: p.down,
      wickUpColor: p.up,
      wickDownColor: p.down,
      priceLineColor: p.fgSubtle,
      priceLineStyle: LineStyle.Dotted,
    });
    const volume = chart.addSeries(HistogramSeries, {
      priceScaleId: "vol",
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false });

    const manager = new DrawingManager(chart, candles, { magnet: "weak", keyboard: true, touchHitTolerance: 16, interactive: cbRef.current.interactive });
    manager.on("add", (d) => {
      if (applying.current) return;
      // A drawing the user just placed: sign it with their colour, then hand it to the Runtime.
      const color = TV.warn;
      applying.current = true;
      manager.update({ ...d, style: { ...d.style, color, textColor: color, width: 2 } } as Drawing);
      applying.current = false;
      cbRef.current.onCreate({ id: d.id, kind: d.kind, points: d.points.map((pt) => ({ time: Number(pt.time), price: pt.price })) });
    });
    manager.on("update", (d) => {
      if (applying.current) return;
      pendingUpdates.current.set(d.id, d);
    });
    manager.on("gestureEnd", () => {
      const list = [...pendingUpdates.current.values()];
      pendingUpdates.current.clear();
      for (const d of list) cbRef.current.onUpdate({ id: d.id, kind: d.kind, points: d.points.map((pt) => ({ time: Number(pt.time), price: pt.price })) });
    });
    manager.on("remove", (d) => {
      if (applying.current) return;
      cbRef.current.onRemove(d.id);
    });
    manager.on("tool", (kind) => cbRef.current.onToolChange(kind));

    /** Remembers the bar under the crosshair. */
    const onMove = (param: MouseEventParams) => {
      if (param.time === undefined || !param.point) {
        setHover(null);
        return;
      }
      setHover(Number(param.time));
    };
    chart.subscribeCrosshairMove(onMove);

    chartRef.current = chart;
    candlesRef.current = candles;
    volumeRef.current = volume;
    managerRef.current = manager;
    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      manager.destroy();
      chart.remove();
      chartRef.current = null;
      candlesRef.current = null;
      volumeRef.current = null;
      managerRef.current = null;
      indicatorSeries.current.clear();
      priceLines.current = [];
      loadedKey.current = null;
    };
  }, []);

  // ---- bars ----------------------------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current;
    const candles = candlesRef.current;
    const volume = volumeRef.current;
    if (!chart || !candles || !volume) return;
    const p = TV;
    const key = `${symbol}|${timeframe}`;
    const range: LogicalRange | null = loadedKey.current === key ? chart.timeScale().getVisibleLogicalRange() : null;
    candles.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close })));
    volume.setData(
      bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.volume, color: withAlpha(b.close >= b.open ? p.up : p.down, look.volumeAlpha) })),
    );
    if (range) chart.timeScale().setVisibleLogicalRange(range);
    else if (bars.length) {
      const visible = intraday ? 180 : 140;
      chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, bars.length - visible), to: bars.length + 4 });
      loadedKey.current = key;
    }
    chart.timeScale().applyOptions({ timeVisible: intraday });
  }, [bars, symbol, timeframe, intraday]);

  // ---- indicators ----------------------------------------------------------------------------
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const s of indicatorSeries.current.values()) chart.removeSeries(s);
    indicatorSeries.current.clear();
    if (!indicators) {
      paneIdsRef.current = [];
      setPaneTops([]);
      return;
    }
    const tops = addIndicators(chart, indicators, enabled, indicatorSeries.current);
    // pane label positions, after layout (and again whenever the tile is resized)
    paneIdsRef.current = tops;
    requestAnimationFrame(measurePanes);
  }, [indicators, enabled]);

  // ---- drawings ------------------------------------------------------------------------------
  useEffect(() => {
    const manager = managerRef.current;
    if (!manager) return;
    applying.current = true;
    try {
      const wanted = new Map(drawings.map((d) => [d.id, d]));
      for (const existing of manager.drawings()) if (!wanted.has(existing.id)) manager.remove(existing.id);
      for (const d of drawings) {
        if (d.points.length !== pointCount(d.kind) && pointCount(d.kind) !== 2) continue;
        const a = chartAuthor(d.author);
        const color = a.color;
        const mine = a.human;
        const hl = highlightAuthor !== null && highlightAuthor === a.id;
        const dim = highlightAuthor !== null && highlightAuthor !== a.id;
        const label = look.fullLabels ? `${a.initials}${d.text ? ` · ${d.text}` : ""}` : a.initials;
        const style = {
          ...(manager.get(d.id)?.style ?? {}),
          ...(d.style ?? {}),
          color: dim ? withAlpha(color, 0.35) : color,
          textColor: dim ? withAlpha(color, 0.45) : color,
          width: hl ? look.drawingWidth + 1 : look.drawingWidth,
          lineStyle: !look.dashedLevels || mine ? "solid" : d.kind === "horizontal-line" ? "dashed" : "solid",
          text: label,
          fontSize: 11,
          horzLabelsAlign: d.kind === "horizontal-line" ? "left" : undefined,
          vertLabelsAlign: "top",
          ...(d.kind === "rectangle" ? { fillColor: withAlpha(color, dim ? 0.04 : 0.1), backgroundColor: withAlpha(color, dim ? 0.04 : 0.1), fillBackground: true } : {}),
        };
        const drawing = {
          id: d.id,
          kind: d.kind,
          points: d.points.map((pt) => ({ time: pt.time as UTCTimestamp, price: pt.price })),
          style,
          name: label,
          locked: !mine || !interactive,
          hidden: hiddenAuthors.includes(a.id),
        } as unknown as Drawing;
        try {
          if (manager.get(d.id)) manager.update(drawing);
          else manager.add(drawing);
        } catch (err) {
          console.warn("Invalid drawing ignored", d.id, err);
        }
      }
    } finally {
      applying.current = false;
    }
  }, [drawings, hiddenAuthors, highlightAuthor, interactive]);

  useEffect(() => {
    managerRef.current?.setInteractive(interactive);
    if (!interactive) managerRef.current?.setTool(null);
  }, [interactive]);

  useEffect(() => {
    const m = managerRef.current;
    if (!m) return;
    if (m.tool() !== tool) m.setTool(tool);
  }, [tool]);

  useEffect(() => {
    if (!focusDrawing) return;
    const m = managerRef.current;
    const chart = chartRef.current;
    const d = drawings.find((x) => x.id === focusDrawing.id);
    if (!m || !chart || !d) return;
    m.select([d.id]);
    const t = d.points[0].time as UTCTimestamp;
    const idx = bars.findIndex((b) => b.time >= t);
    if (idx >= 0) {
      const r = chart.timeScale().getVisibleLogicalRange();
      const width = r ? r.to - r.from : 160;
      if (!r || idx < r.from || idx > r.to) chart.timeScale().setVisibleLogicalRange({ from: idx - width * 0.3, to: idx + width * 0.7 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusDrawing]);

  // ---- trade and order levels ----------------------------------------------------------------
  useEffect(() => {
    const candles = candlesRef.current;
    if (!candles) return;
    const p = TV;
    for (const pl of priceLines.current) candles.removePriceLine(pl);
    priceLines.current = marks.map((m) => {
      const color = m.tone === "tp" ? p.up : m.tone === "sl" ? p.down : m.tone === "trail" ? p.warn : m.tone === "pending" ? withAlpha(p.accent, 0.8) : p.accent;
      return candles.createPriceLine({
        price: m.price,
        color: look.markAlpha < 1 ? withAlpha(color, look.markAlpha) : color,
        lineWidth: 1,
        lineStyle: look.markStyle === LineStyle.Solid ? (m.tone === "pending" ? LineStyle.Dotted : LineStyle.Solid) : m.tone === "pending" ? LineStyle.SparseDotted : LineStyle.Dashed,
        axisLabelVisible: true,
        title: m.title,
        axisLabelColor: color,
        axisLabelTextColor: p.ground,
      });
    });
  }, [marks, bars]);

  const hint = toolHintFor(tool);

  return (
    <div className={cn("relative min-h-0 min-w-0", props.className)}>
      <div ref={hostRef} className="absolute inset-0" />
      <ChartLegend bars={bars} hover={hover} indicators={indicators} enabled={enabled} paneTops={paneTops}>
        {props.children}
      </ChartLegend>
      {hint && (
        <div className="pointer-events-none absolute bottom-9 left-1/2 z-10 -translate-x-1/2 rounded-md border border-[#363a45] bg-[#1e222d]/95 px-2.5 py-1 text-xs text-[#b2b5be] shadow-[0_8px_24px_-8px_rgb(0_0_0/0.6)]">
          {hint}
        </div>
      )}
    </div>
  );
}
