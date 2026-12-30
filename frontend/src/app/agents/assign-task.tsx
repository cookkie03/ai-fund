/** The dialog that adds a task to an agent's queue. */
import { useState } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { isSymbol } from "@/lib/format"

/**
 * Assign task (DECISIONS §17 AD7): what, on which instrument, when. It joins the agent's queue, one task at a time.
 * Without a time the task is due at once and starts at the next free slot; with one it runs once. There is no repeat.
 */
export function AssignTaskDialog({ agent, ticker: fixedTicker, open, onOpenChange }: { agent: string | null; ticker?: string | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { connection } = useRuntime()
  const [what, setWhat] = useState("")
  const [ticker, setTicker] = useState("")
  const [when, setWhen] = useState<"next" | "at">("next")
  const [at, setAt] = useState("")
  const enqueue = useCommand("enqueue_task", { success: "Task added to the agent's queue" })
  const sym = (fixedTicker ?? ticker).trim().toUpperCase()
  const atMs = at ? new Date(at).getTime() : NaN
  const ok = !!agent && !!what.trim() && isSymbol(sym) && (when === "next" || (Number.isFinite(atMs) && atMs > Date.now())) && connection.reachable
  /** Closes the dialog and empties the fields. */
  const close = () => { onOpenChange(false); setWhat(""); setTicker(""); setWhen("next"); setAt("") }
  /** Sends the task when the form is complete. */
  const submit = () => {
    if (!ok || !agent) return
    enqueue.mutate({ agent, ticker: sym, reason: what.trim(), ...(when === "at" ? { when_ts: new Date(atMs).toISOString() } : {}) }, { onSuccess: close })
  }
  return (
    <Surface
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : close())}
      title={`Assign a task to the ${agent ? resolveActor(agent).name : "agent"}`}
      description="It joins the agent's queue: one task runs at a time."
      footer={<><Button variant="outline" onClick={close}>Cancel</Button><Button onClick={submit} disabled={!ok || enqueue.isPending}>Add to queue</Button></>}
    >
      <div className="flex flex-col gap-4">
        <Field><FieldLabel htmlFor="task-what">What</FieldLabel><Textarea id="task-what" rows={3} value={what} placeholder="Re-check the levels after the earnings call" onChange={(e) => setWhat(e.target.value)} /></Field>
        {!fixedTicker && <Field><FieldLabel htmlFor="task-ticker">Instrument</FieldLabel><Input id="task-ticker" value={ticker} placeholder="NVDA" className="uppercase" onChange={(e) => setTicker(e.target.value)} /><FieldDescription>{sym && !isSymbol(sym) ? "Not a valid symbol: a letter, then up to six letters, digits or dots." : "Every task runs on one instrument."}</FieldDescription></Field>}
        <Field>
          <FieldLabel>When</FieldLabel>
          <ToggleGroup value={[when]} onValueChange={(v) => v[0] && setWhen(v[0] as "next" | "at")} variant="outline" size="sm">
            <ToggleGroupItem value="next">Next in queue</ToggleGroupItem>
            <ToggleGroupItem value="at">At a time</ToggleGroupItem>
          </ToggleGroup>
          {when === "at" && <Input type="datetime-local" aria-label="Time" value={at} onChange={(e) => setAt(e.target.value)} />}
          <FieldDescription>{when === "next" ? "It starts as soon as the agents are free." : "In your time zone. It runs once."}</FieldDescription>
        </Field>
        {!connection.reachable && <p className="text-sm text-muted-foreground">Runtime unreachable: tasks can be added as soon as it answers.</p>}
      </div>
    </Surface>
  )
}
