import * as React from "react"
import { CheckIcon, XIcon } from "lucide-react"
import { Button } from "@/ds/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { Drawer, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from "@/ds/ui/drawer"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Skeleton } from "@/ds/ui/skeleton"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { cn } from "cn"

/** A dollar amount or "—"; `sign` also writes the plus. */
const usd = (v: number | null | undefined, sign = false) =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v < 0 ? "−" : sign && v > 0 ? "+" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export type GateVerdict = { ok: boolean; reasons: string[] } | null

/** Dialog on desktop, bottom sheet on phone (DECISIONS §2: every overlay is a sheet on phone). */
export function Surface({ open, onOpenChange, title, description, children, footer, wide, className }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: string; children: React.ReactNode; footer: React.ReactNode; wide?: boolean; className?: string }) {
  const mobile = useIsMobile()
  if (mobile)
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[94dvh]">
          <DrawerHeader><DrawerTitle>{title}</DrawerTitle>{description && <DrawerDescription>{description}</DrawerDescription>}</DrawerHeader>
          <div className="flex flex-col gap-4 overflow-y-auto px-4">{children}</div>
          <DrawerFooter className="flex-col-reverse">{footer}</DrawerFooter>
        </DrawerContent>
      </Drawer>
    )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("max-h-[90vh] overflow-y-auto overflow-x-hidden", wide ? "sm:max-w-xl" : "sm:max-w-lg", className)}>
        <DialogHeader><DialogTitle>{title}</DialogTitle>{description && <DialogDescription>{description}</DialogDescription>}</DialogHeader>
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** "Preview from the Runtime · no effect": figures and the risk gate's verdict before anything is sent. */
export function PreviewBox({ rows, gate, loading, note }: { rows: [string, React.ReactNode][]; gate?: GateVerdict; loading?: boolean; note?: string }) {
  return (
    <div className="flex flex-col gap-2.5 rounded-xl p-3.5 ring-1 ring-border">
      <span className="text-xs text-muted-foreground">Preview from the Runtime · no effect</span>
      {loading ? <Skeleton className="h-16" /> : (
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm tabular-nums">
          {rows.map(([k, v]) => <React.Fragment key={k}><dt className="text-muted-foreground">{k}</dt><dd className="text-right">{v}</dd></React.Fragment>)}
        </dl>
      )}
      {gate && (gate.ok
        ? <ToneBadge tone="success" className="self-start"><CheckIcon />Risk gate: passes · all rules respected</ToneBadge>
        : <ToneBadge tone="destructive" className="h-auto self-start whitespace-normal py-0.5"><XIcon />Risk gate: blocked · {gate.reasons.join(" · ") || "no reason given"}</ToneBadge>)}
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
    </div>
  )
}

/** The "Reason" text box of the order dialog. */
function Reason({ value, onChange, placeholder = "Required — recorded in the activity log." }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return <Field><FieldLabel>Reason</FieldLabel><Textarea value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} /></Field>
}

export type SellPreview = { price: number | null; value: number | null; realizedPnl: number | null; openRisk?: string; gate: GateVerdict }

/** Sell all or part of a position (F7): Shares, Amount $ or % of position, Market or Limit, preview, required reason. */
export function SellDialog({ open, onOpenChange, symbol, held, price, preview, previewLoading, onChange, onSubmit, busy, disabledReason }: {
  open: boolean
  onOpenChange: (o: boolean) => void
  symbol: string
  held: number
  price: number | null
  preview?: SellPreview | null
  previewLoading?: boolean
  onChange?: (v: { qty: number; orderType: "market" | "limit"; limit: number | null }) => void
  onSubmit: (v: { qty: number | null; orderType: "market" | "limit"; limit: number | null; reason: string }) => void
  busy?: boolean
  disabledReason?: string | null
}) {
  const [unit, setUnit] = React.useState<"shares" | "usd" | "pct">("shares")
  const [shares, setShares] = React.useState(held)
  const [type, setType] = React.useState<"market" | "limit">("market")
  const [limit, setLimit] = React.useState("")
  const [reason, setReason] = React.useState("")
  React.useEffect(() => { if (open) { setShares(held); setReason(""); setType("market"); setLimit("") } }, [open, held])
  const px = price ?? 0
  const lim = type === "limit" ? Number(limit) || null : null
  const limitMissing = type === "limit" && !(lim !== null && lim > 0)
  React.useEffect(() => { if (open) onChange?.({ qty: shares, orderType: type, limit: lim }) }, [open, shares, type, lim]) // eslint-disable-line react-hooks/exhaustive-deps
  const frac = held ? shares / held : 0
  const shown = unit === "shares" ? String(shares) : unit === "usd" ? (shares * px).toFixed(2) : (frac * 100).toFixed(0)
  /** Turns what was typed (shares, dollars or percent) into a number of shares. */
  const setFrom = (v: string) => {
    const n = Number(v.replace(/[^0-9.]/g, "")) || 0
    const s = unit === "shares" ? n : unit === "usd" ? (px ? n / px : 0) : (held * n) / 100
    setShares(Math.max(0, Math.min(held, Math.round(s))))
  }
  const all = shares === held
  return (
    <Surface open={open} onOpenChange={onOpenChange} title={`Sell ${symbol}`} description="Closes all or part of the position. Nothing is sent until you confirm."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="destructive" disabled={!!disabledReason || busy || shares <= 0 || limitMissing || reason.trim().length < 3 || preview?.gate?.ok === false} onClick={() => onSubmit({ qty: all ? null : shares, orderType: type, limit: lim, reason: reason.trim() })}>Sell {all ? "all" : shares} {symbol}</Button></>}>
      <Field>
        <div className="flex items-center justify-between gap-2"><FieldLabel>How much</FieldLabel>
          <ToggleGroup value={[unit]} onValueChange={(v) => v[0] && setUnit(v[0] as typeof unit)} variant="outline" size="sm">
            <ToggleGroupItem value="shares">Shares</ToggleGroupItem><ToggleGroupItem value="usd">Amount $</ToggleGroupItem><ToggleGroupItem value="pct">% of position</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <Input inputMode="decimal" value={shown} onChange={(e) => setFrom(e.target.value)} aria-label="Amount to sell" />
        <div className="grid grid-cols-4 gap-1.5">{[0.25, 0.5, 0.75, 1].map((f) => <Button key={f} size="sm" variant={Math.round(held * f) === shares ? "secondary" : "outline"} onClick={() => setShares(Math.round(held * f))}>{f === 1 ? "All" : `${f * 100}%`}</Button>)}</div>
        <FieldDescription className="tabular-nums">{shares} of {held} shares · {usd(shares * px)} · {(frac * 100).toFixed(0)}% of the position</FieldDescription>
      </Field>
      <Field>
        <FieldLabel>Order type</FieldLabel>
        <ToggleGroup value={[type]} onValueChange={(v) => v[0] && setType(v[0] as typeof type)} variant="outline" size="sm"><ToggleGroupItem value="market">Market</ToggleGroupItem><ToggleGroupItem value="limit">Limit</ToggleGroupItem></ToggleGroup>
        {type === "limit" && <Input inputMode="decimal" placeholder="Limit price" value={limit} onChange={(e) => setLimit(e.target.value)} />}
      </Field>
      <PreviewBox loading={previewLoading} gate={preview?.gate} rows={[["Estimated price", usd(preview?.price ?? px)], ["Estimated value", usd(preview?.value ?? shares * px)], ["Realized P&L", <span key="p" className={cn((preview?.realizedPnl ?? 0) > 0 && "text-success", (preview?.realizedPnl ?? 0) < 0 && "text-destructive")}>{usd(preview?.realizedPnl, true)}</span>], ...(preview?.openRisk ? [["Open risk", preview.openRisk] as [string, string]] : [])]} />
      <Reason value={reason} onChange={setReason} />
      {disabledReason && <p className="text-xs text-destructive">{disabledReason}</p>}
    </Surface>
  )
}

export type ExitsPreview = { openRiskBefore: number | null; openRisk: number | null; openRiskFraction: number | null; gate: GateVerdict }

/** Modify stop loss and take profit together (F7). */
export function ExitsDialog({ open, onOpenChange, symbol, price, stop, target, preview, previewLoading, onChange, onSubmit, busy, disabledReason }: {
  open: boolean
  onOpenChange: (o: boolean) => void
  symbol: string
  price: number | null
  stop: number | null
  target: number | null
  preview?: ExitsPreview | null
  previewLoading?: boolean
  onChange?: (v: { stop: number | null; target: number | null }) => void
  onSubmit: (v: { stop: number | null; target: number | null; reason: string }) => void
  busy?: boolean
  disabledReason?: string | null
}) {
  const [s, setS] = React.useState(stop?.toString() ?? "")
  const [t, setT] = React.useState(target?.toString() ?? "")
  const [reason, setReason] = React.useState("")
  React.useEffect(() => { if (open) { setS(stop?.toString() ?? ""); setT(target?.toString() ?? ""); setReason("") } }, [open, stop, target])
  const sv = s === "" ? null : Number(s), tv = t === "" ? null : Number(t)
  React.useEffect(() => { if (open) onChange?.({ stop: sv, target: tv }) }, [open, sv, tv]) // eslint-disable-line react-hooks/exhaustive-deps
  /** How far a level is from the price, in words. */
  const dist = (v: number | null) => (v !== null && price ? `${(((v - price) / price) * 100).toFixed(1)}% from price` : "")
  const changed = sv !== stop || tv !== target
  return (
    <Surface open={open} onOpenChange={onOpenChange} title={`Modify exits · ${symbol}`} description={price ? `Last $${price.toFixed(2)}. Both exits are sent together as one change.` : "Both exits are sent together as one change."}
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={!!disabledReason || busy || !changed || (sv === null && tv === null) || reason.trim().length < 3 || preview?.gate?.ok === false} onClick={() => onSubmit({ stop: sv, target: tv, reason: reason.trim() })}>Update exits</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field><FieldLabel>Stop loss</FieldLabel><Input inputMode="decimal" value={s} onChange={(e) => setS(e.target.value)} placeholder="None" /><FieldDescription>Now {stop !== null ? `$${stop.toFixed(2)}` : "none"} · {dist(sv)}</FieldDescription></Field>
        <Field><FieldLabel>Take profit</FieldLabel><Input inputMode="decimal" value={t} onChange={(e) => setT(e.target.value)} placeholder="None" /><FieldDescription>Now {target !== null ? `$${target.toFixed(2)}` : "none"} · {dist(tv)}</FieldDescription></Field>
      </div>
      <PreviewBox loading={previewLoading} gate={preview?.gate} rows={[["Open risk to stop", `${usd(preview?.openRiskBefore)} → ${usd(preview?.openRisk)}`], ["Share of the fund", preview?.openRiskFraction != null ? `${(preview.openRiskFraction * 100).toFixed(2)}%` : "—"]]} />
      <Reason value={reason} onChange={setReason} />
      {disabledReason && <p className="text-xs text-destructive">{disabledReason}</p>}
    </Surface>
  )
}

export type OrderPreview = { value: number | null; risk: number | null; positionAfter?: string; openRiskAfter?: string; gate: GateVerdict }

/** Manual order (Markets Q8): side, type, how much, prices when needed, bracket, time in force, preview, required reason. */
export function OrderDialog({ open, onOpenChange, symbol, price, equity, defaultSide = "buy", bracket, preview, previewLoading, onChange, onSubmit, busy, disabledReason, note }: {
  open: boolean
  onOpenChange: (o: boolean) => void
  symbol: string
  price: number | null
  equity: number | null
  defaultSide?: "buy" | "sell"
  bracket?: { stop: number | null; target: number | null }
  preview?: OrderPreview | null
  previewLoading?: boolean
  onChange?: (v: OrderValues) => void
  onSubmit: (v: OrderValues & { reason: string }) => void
  busy?: boolean
  disabledReason?: string | null
  note?: string
}) {
  const [side, setSide] = React.useState<"buy" | "sell">(defaultSide)
  const [type, setType] = React.useState<OrderValues["type"]>("market")
  const [unit, setUnit] = React.useState<"shares" | "usd" | "pct">("shares")
  const [shares, setShares] = React.useState(0)
  const [limit, setLimit] = React.useState("")
  const [stopPx, setStopPx] = React.useState("")
  const [bStop, setBStop] = React.useState("")
  const [bTarget, setBTarget] = React.useState("")
  const [tif, setTif] = React.useState<"day" | "gtc">("day")
  const [reason, setReason] = React.useState("")
  React.useEffect(() => {
    if (!open) return
    setSide(defaultSide); setType("market"); setShares(0); setLimit(""); setStopPx(""); setReason(""); setTif("day")
    setBStop(bracket?.stop?.toString() ?? ""); setBTarget(bracket?.target?.toString() ?? "")
  }, [open, defaultSide, bracket?.stop, bracket?.target])
  const px = price ?? 0
  const eq = equity ?? 0
  const values: OrderValues = { side, type, qty: shares, limit: limit === "" ? null : Number(limit), stop: stopPx === "" ? null : Number(stopPx), bracketStop: bStop === "" ? null : Number(bStop), bracketTarget: bTarget === "" ? null : Number(bTarget), tif }
  const key = JSON.stringify(values)
  React.useEffect(() => { if (open && shares > 0) onChange?.(values) }, [open, key]) // eslint-disable-line react-hooks/exhaustive-deps
  const shown = unit === "shares" ? String(shares) : unit === "usd" ? (shares * px).toFixed(2) : eq ? ((shares * px * 100) / eq).toFixed(2) : "0"
  /** Turns what was typed (shares, dollars or percent) into a number of shares. */
  const setFrom = (v: string) => {
    const n = Number(v.replace(/[^0-9.]/g, "")) || 0
    setShares(Math.max(0, Math.round(unit === "shares" ? n : unit === "usd" ? (px ? n / px : 0) : px ? (eq * n) / 100 / px : 0)))
  }
  const needLimit = type === "limit" || type === "stop_limit", needStop = type === "stop" || type === "stop_limit"
  /** True for a price above zero. */
  const pos = (n: number | null) => n !== null && Number.isFinite(n) && n > 0
  const pricesMissing = (needLimit && !pos(values.limit)) || (needStop && !pos(values.stop))
  return (
    <Surface open={open} onOpenChange={onOpenChange} wide title={`New order · ${symbol}`} description={`${price ? `$${price.toFixed(2)} now · ` : ""}passes the same risk gate as the PM's orders. Nothing is sent until you confirm.`}
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={!!disabledReason || busy || shares <= 0 || pricesMissing || reason.trim().length < 5 || preview?.gate?.ok === false} onClick={() => onSubmit({ ...values, reason: reason.trim() })}>Send {side} order · {shares} {symbol}</Button></>}>
      <div className="flex flex-wrap items-end gap-3">
        <Field className="w-auto"><FieldLabel>Side</FieldLabel><ToggleGroup value={[side]} onValueChange={(v) => v[0] && setSide(v[0] as typeof side)} variant="outline" size="sm"><ToggleGroupItem value="buy">Buy</ToggleGroupItem><ToggleGroupItem value="sell">Sell</ToggleGroupItem></ToggleGroup></Field>
        <Field className="w-auto"><FieldLabel>Type</FieldLabel><ToggleGroup value={[type]} onValueChange={(v) => v[0] && setType(v[0] as typeof type)} variant="outline" size="sm"><ToggleGroupItem value="market">Market</ToggleGroupItem><ToggleGroupItem value="limit">Limit</ToggleGroupItem><ToggleGroupItem value="stop">Stop</ToggleGroupItem><ToggleGroupItem value="stop_limit">Stop limit</ToggleGroupItem></ToggleGroup></Field>
      </div>
      <Field>
        <div className="flex items-center justify-between gap-2"><FieldLabel>How much</FieldLabel><ToggleGroup value={[unit]} onValueChange={(v) => v[0] && setUnit(v[0] as typeof unit)} variant="outline" size="sm"><ToggleGroupItem value="shares">Shares</ToggleGroupItem><ToggleGroupItem value="usd">$</ToggleGroupItem><ToggleGroupItem value="pct">% of portfolio</ToggleGroupItem></ToggleGroup></div>
        <Input inputMode="decimal" value={shown} onChange={(e) => setFrom(e.target.value)} aria-label="Amount" />
        <div className="grid grid-cols-4 gap-1.5">{[0.005, 0.01, 0.02, 0.05].map((f) => { const n = px ? Math.round((eq * f) / px) : 0; return <Button key={f} size="sm" variant={n === shares && n > 0 ? "secondary" : "outline"} onClick={() => setShares(n)}>{f * 100}%</Button> })}</div>
        <FieldDescription className="tabular-nums">{shares} shares · {usd(shares * px)} · {eq ? ((shares * px * 100) / eq).toFixed(2) : "0.00"}% of the portfolio</FieldDescription>
      </Field>
      {(needLimit || needStop) && (
        <div className="grid grid-cols-2 gap-3">
          {needLimit && <Field><FieldLabel>Limit price</FieldLabel><Input inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></Field>}
          {needStop && <Field><FieldLabel>Stop price</FieldLabel><Input inputMode="decimal" value={stopPx} onChange={(e) => setStopPx(e.target.value)} /></Field>}
        </div>
      )}
      <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-3">
        <Field><FieldLabel>Bracket stop</FieldLabel><Input inputMode="decimal" value={bStop} onChange={(e) => setBStop(e.target.value)} placeholder="None" /></Field>
        <Field><FieldLabel>Bracket target</FieldLabel><Input inputMode="decimal" value={bTarget} onChange={(e) => setBTarget(e.target.value)} placeholder="None" /></Field>
        <Field className="w-auto"><FieldLabel>Time in force</FieldLabel><ToggleGroup value={[tif]} onValueChange={(v) => v[0] && setTif(v[0] as typeof tif)} variant="outline" size="sm"><ToggleGroupItem value="day">Day</ToggleGroupItem><ToggleGroupItem value="gtc">GTC</ToggleGroupItem></ToggleGroup></Field>
      </div>
      {bracket && (bracket.stop !== null || bracket.target !== null) && <p className="-mt-2 text-xs text-muted-foreground">Stop and target prefilled from the Risk Manager's levels. Leave empty for none.</p>}
      <PreviewBox loading={previewLoading} gate={preview?.gate} note={note} rows={[["Estimated value", usd(preview?.value ?? shares * px)], ["Risk to stop", usd(preview?.risk ?? (values.bracketStop !== null ? Math.abs(px - values.bracketStop) * shares : null))], ...(preview?.positionAfter ? [["Position after", preview.positionAfter] as [string, string]] : []), ...(preview?.openRiskAfter ? [["Open risk after", preview.openRiskAfter] as [string, string]] : [])]} />
      <Reason value={reason} onChange={setReason} placeholder="Required — recorded in Decisions and sent to the PM." />
      {disabledReason && <p className="text-xs text-destructive">{disabledReason}</p>}
    </Surface>
  )
}

export type OrderValues = { side: "buy" | "sell"; type: "market" | "limit" | "stop" | "stop_limit"; qty: number; limit: number | null; stop: number | null; bracketStop: number | null; bracketTarget: number | null; tif: "day" | "gtc" }
