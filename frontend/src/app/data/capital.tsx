/** The dialogs that move money: sell, change stop and target, new order. */
import { useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { SellDialog, ExitsDialog, OrderDialog, type GateVerdict } from "@/ds/blocks/capital-dialogs"
import { toNum } from "@/lib/format"
import { CommandRefused, errorText, type CommandInput } from "@/lib/runtime/client"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

/** Why capital actions are off right now, or null. */
export function useCapitalOff(orders = true): string | null {
  const { health, connection } = useRuntime()
  if (!connection.reachable && !connection.booting) return "Runtime unreachable: commands are paused."
  if (orders && health?.halted) return "Trading is halted: no order can be sent until you resume."
  return null
}

/** The value, once it has stopped changing for `ms` milliseconds. */
function useDebounced<T>(value: T, ms = 350): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return settled
}

/**
 * What a capital command would do (`dry_run`), asked again when the input changes; nothing is sent to the broker.
 * A null input asks nothing.
 */
function useDryRun<N extends "close_position" | "modify_exit">(name: N, input: CommandInput<N> | null) {
  const { client, target } = useRuntime()
  return useQuery({
    queryKey: ["dry_run", name, target.id, input],
    queryFn: () => client.command(name, input!),
    enabled: input !== null,
    gcTime: 0,
  })
}

/** The verdict of the risk gate inside an answer, or null when there is none. */
function gateOf(value: unknown): GateVerdict {
  if (!value || typeof value !== "object" || !("allowed" in value) || !("reasons" in value) || !Array.isArray(value.reasons)) return null
  return { ok: value.allowed === true, reasons: value.reasons.map(String) }
}

/** The gate verdict to show: a refusal of the real command wins over the preview's. */
function gateShown(refusal: Error | null, preview: { ok: boolean; reasons: string[]; data: Record<string, unknown> } | undefined, previewError: Error | null): GateVerdict {
  if (refusal instanceof CommandRefused) return { ok: false, reasons: refusal.reasons }
  if (previewError) return { ok: false, reasons: [errorText(previewError)] }
  if (!preview) return null
  return preview.ok ? gateOf(preview.data.risk_gate) : { ok: false, reasons: preview.reasons }
}

export type PositionRef = { symbol: string; qty: number; price: number | null; stop: number | null; target: number | null }

/** Sell dialog wired to close_position (dry run for the preview, then the real command). */
export function SellFlow({ position, open, onOpenChange }: { position: PositionRef | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const close = useCommand("close_position", { success: (_, input) => (input.qty == null ? `Close of ${input.ticker} sent` : `Reduction of ${input.ticker} sent`) })
  const off = useCapitalOff()
  const [request, setRequest] = useState<{ qty: number; orderType: "market" | "limit"; limit: number | null } | null>(null)
  const asked = useDebounced(request)
  /** The command for a number of shares; all of them is sent as null. */
  const command = (qty: number | null, orderType: "market" | "limit", limit: number | null) => ({
    ticker: position?.symbol ?? "", qty: qty !== null && position && qty < position.qty ? qty : null, order_type: orderType, limit_price: limit,
  })
  const complete = asked && asked.qty > 0 && (asked.orderType === "market" || (asked.limit ?? 0) > 0)
  const preview = useDryRun("close_position", open && position && complete ? { ...command(asked.qty, asked.orderType, asked.limit), dry_run: true } : null)
  const data = preview.data?.ok ? preview.data.data : undefined
  // A refusal belongs to the values it was about: forget it when they change or the dialog closes.
  useEffect(() => close.reset(), [open, asked]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!position) return null
  return (
    <SellDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={position.symbol}
      held={position.qty}
      price={position.price}
      preview={{ price: toNum(data?.reference_price), value: toNum(data?.estimated_value), realizedPnl: toNum(data?.estimated_realized_pnl), gate: gateShown(close.error, preview.data, preview.error) }}
      previewLoading={preview.isLoading}
      onChange={setRequest}
      busy={close.isPending}
      disabledReason={off}
      onSubmit={(v) => close.mutate({ ...command(v.qty, v.orderType, v.limit), reason: v.reason, confirm: true }, { onSuccess: () => onOpenChange(false) })}
    />
  )
}

/** Modify exits wired to modify_exit. */
export function ExitsFlow({ position, open, onOpenChange }: { position: PositionRef | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const modify = useCommand("modify_exit", { success: (_, input) => `Exits of ${input.ticker} updated` })
  const off = useCapitalOff()
  const [request, setRequest] = useState<{ stop: number | null; target: number | null } | null>(null)
  const asked = useDebounced(request)
  const complete = asked && (asked.stop !== null || asked.target !== null)
  const preview = useDryRun("modify_exit", open && position && complete ? { ticker: position.symbol, stop_price: asked.stop, target_price: asked.target, dry_run: true } : null)
  const data = preview.data?.ok ? preview.data.data : undefined
  // A refusal belongs to the values it was about: forget it when they change or the dialog closes.
  useEffect(() => modify.reset(), [open, asked]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!position) return null
  return (
    <ExitsDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={position.symbol}
      price={position.price}
      stop={position.stop}
      target={position.target}
      preview={{ openRiskBefore: toNum(data?.open_risk_before), openRisk: toNum(data?.open_risk), openRiskFraction: toNum(data?.open_risk_fraction), gate: gateShown(modify.error, preview.data, preview.error) }}
      previewLoading={preview.isLoading}
      onChange={setRequest}
      busy={modify.isPending}
      disabledReason={off}
      onSubmit={(v) => modify.mutate({ ticker: position.symbol, stop_price: v.stop, target_price: v.target, reason: v.reason, confirm: true }, { onSuccess: () => onOpenChange(false) })}
    />
  )
}

/**
 * Manual order (Markets Q8–Q10). There is no manual-order command yet, so the dialog shows the order and its
 * figures but cannot send it: the gap is on the project board.
 */
export function OrderFlow({ symbol, price, bracket, open, onOpenChange, defaultSide }: { symbol: string; price: number | null; bracket?: { stop: number | null; target: number | null }; open: boolean; onOpenChange: (o: boolean) => void; defaultSide?: "buy" | "sell" }) {
  const summary = useRead("portfolio_summary", {}, { enabled: open })
  const off = useCapitalOff()
  return (
    <OrderDialog
      open={open}
      onOpenChange={onOpenChange}
      symbol={symbol}
      price={price}
      equity={summary.data?.ts ? summary.data.equity : null}
      defaultSide={defaultSide}
      bracket={bracket}
      disabledReason={off ?? "Manual orders are not available yet: the order can't be sent from here."}
      note="Manual orders pass the same risk gate as the PM's, are signed by you and recorded in Decisions."
      onSubmit={() => onOpenChange(false)}
    />
  )
}
