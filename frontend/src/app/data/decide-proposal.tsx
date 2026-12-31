/** The dialog where the user decides a proposal in the Portfolio Manager's place. */
import { DecideDialog } from "@/ds/blocks/proposals"
import { fmtAge, parseTs } from "@/lib/format"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

/** Noon of the chosen day: the same day in every time zone the program may run in. */
const noonOf = (day: Date) => new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), 12)).toISOString()

/** Asks for the decision and its reason, sends them, and closes once the program accepted them. */
export function DecideProposal({ proposal: p, open, onOpenChange }: {
  proposal: ReadAnswer<"proposals">[number]
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { health } = useRuntime()
  const decide = useCommand("decide_proposal", { success: "Decision sent to the Portfolio Manager" })
  return (
    <DecideDialog
      p={{
        id: String(p.id),
        agent: p.agent,
        instrument: p.ticker,
        side: (p.direction ?? "").toLowerCase().startsWith("s") ? "Sell" : "Long",
        conviction: p.conviction ?? 0,
        size: p.sizing_fraction !== null ? `${(p.sizing_fraction * 100).toFixed(1)}%` : "—",
        rr: p.risk_reward ?? 0,
        waiting: fmtAge(parseTs(p.submitted_ts ?? null)),
      }}
      open={open}
      onOpenChange={onOpenChange}
      halted={!!health?.halted}
      onSubmit={({ action, reason, until }) =>
        decide.mutate(
          { proposal_id: p.id, action, reason, confirm: true, when: action === "defer" && until ? noonOf(until) : null },
          { onSuccess: () => onOpenChange(false) },
        )
      }
    />
  )
}
