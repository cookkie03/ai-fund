import { useEffect, useRef, useState } from "react"
import { SellDialog, ExitsDialog, OrderDialog, type SellPreview, type ExitsPreview } from "@/ds/blocks/capital-dialogs"
import { useClosePosition, useModifyExit, useSummary } from "@/features/portfolio/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { sourced } from "./read"

/** Why capital actions are off right now, or null. */
export function useCapitalOff(orders = true): string | null {
  const { health, connection } = useRuntime()
  if (!connection.reachable && !connection.booting) return "Runtime unreachable: commands are paused."
  if (orders && health?.halted) return "Trading is halted: no order can be sent until you resume."
  return null
}

function useDebounced<T>(value: T, ms = 350): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

export type PositionRef = { symbol: string; qty: number; price: number | null; stop: number | null; target: number | null }

/** Sell dialog wired to close_position (dry run for the preview, then the real command). */
export function SellFlow({ position, open, onOpenChange }: { position: PositionRef | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const close = useClosePosition()
  const off = useCapitalOff()
  const [req, setReq] = useState<{ qty: number; orderType: "market" | "limit"; limit: number | null } | null>(null)
  const [preview, setPreview] = useState<SellPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const d = useDebounced(req)
  const seq = useRef(0)
  useEffect(() => {
    if (!open || !position || !d || d.qty <= 0 || (d.orderType === "limit" && !(d.limit && d.limit > 0))) return
    const n = ++seq.current
    setLoading(true)
    close.mutateAsync({ ticker: position.symbol, qty: d.qty >= position.qty ? null : d.qty, order_type: d.orderType, limit_price: d.limit, dry_run: true, confirm: true })
      .then((r) => { if (n === seq.current) setPreview(r.data ? { price: r.data.est_price, value: r.data.est_value, realizedPnl: r.data.realized_pnl, gate: r.data.gate ?? (r.ok ? null : { ok: false, reasons: r.ok ? [] : r.reasons }) } : r.ok ? null : { price: null, value: null, realizedPnl: null, gate: { ok: false, reasons: r.reasons } }) })
      .catch(() => { if (n === seq.current) setPreview(null) })
      .finally(() => { if (n === seq.current) setLoading(false) })
  }, [open, position, d]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!position) return null
  return (
    <SellDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={position.symbol}
      held={position.qty}
      price={position.price}
      preview={preview}
      previewLoading={loading}
      onChange={setReq}
      busy={close.isPending && !close.variables?.dry_run}
      disabledReason={off}
      onSubmit={(v) => close.mutate({ ticker: position.symbol, qty: v.qty, order_type: v.orderType, limit_price: v.limit, reason: v.reason, confirm: true }, { onSuccess: (r) => (r.ok ? onOpenChange(false) : setPreview((pv) => ({ price: pv?.price ?? null, value: pv?.value ?? null, realizedPnl: pv?.realizedPnl ?? null, gate: { ok: false, reasons: r.reasons } }))) })}
    />
  )
}

/** Modify exits wired to modify_exit. */
export function ExitsFlow({ position, open, onOpenChange }: { position: PositionRef | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const modify = useModifyExit()
  const off = useCapitalOff()
  const [req, setReq] = useState<{ stop: number | null; target: number | null } | null>(null)
  const [preview, setPreview] = useState<ExitsPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const d = useDebounced(req)
  const seq = useRef(0)
  useEffect(() => {
    if (!open || !position || !d) return
    const n = ++seq.current
    setLoading(true)
    modify.mutateAsync({ ticker: position.symbol, stop_price: d.stop, target_price: d.target, dry_run: true, confirm: true })
      .then((r) => { if (n === seq.current) setPreview(r.data ? { openRiskBefore: r.data.open_risk_before, openRisk: r.data.open_risk, openRiskFraction: r.data.open_risk_fraction, gate: r.data.gate } : r.ok ? null : { openRiskBefore: null, openRisk: null, openRiskFraction: null, gate: { ok: false, reasons: r.reasons } }) })
      .catch(() => { if (n === seq.current) setPreview(null) })
      .finally(() => { if (n === seq.current) setLoading(false) })
  }, [open, position, d]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!position) return null
  return (
    <ExitsDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={position.symbol}
      price={position.price}
      stop={position.stop}
      target={position.target}
      preview={preview}
      previewLoading={loading}
      onChange={setReq}
      busy={modify.isPending && !modify.variables?.dry_run}
      disabledReason={off}
      onSubmit={(v) => modify.mutate({ ticker: position.symbol, stop_price: v.stop, target_price: v.target, reason: v.reason, confirm: true }, { onSuccess: (r) => (r.ok ? onOpenChange(false) : setPreview((pv) => ({ openRiskBefore: pv?.openRiskBefore ?? null, openRisk: pv?.openRisk ?? null, openRiskFraction: pv?.openRiskFraction ?? null, gate: { ok: false, reasons: r.reasons } }))) })}
    />
  )
}

/**
 * Manual order (Markets Q8–Q10). The Runtime has no manual-order command yet, so the dialog shows the order and its
 * figures but cannot send it: the gap is on the project board.
 */
export function OrderFlow({ symbol, price, bracket, open, onOpenChange, defaultSide }: { symbol: string; price: number | null; bracket?: { stop: number | null; target: number | null }; open: boolean; onOpenChange: (o: boolean) => void; defaultSide?: "buy" | "sell" }) {
  const summary = useSummary()
  const s = sourced(summary.data)
  const off = useCapitalOff()
  return (
    <OrderDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={symbol}
      price={price}
      equity={s?.equity ?? null}
      defaultSide={defaultSide}
      bracket={bracket}
      disabledReason={off ?? "The Runtime does not expose manual orders yet: the order can't be sent from here."}
      note="Manual orders pass the same risk gate as the PM's, are signed by you and recorded in Decisions."
      onSubmit={() => onOpenChange(false)}
    />
  )
}
