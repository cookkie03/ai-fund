/** Changing a task that waits in the queue. */
import { useState } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Surface } from "@/ds/blocks/capital-dialogs"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

/** The button of a task in the queue: start it now, give it another time, or cancel it. */
export function ChangeTask({ task }: { task: ReadAnswer<"timeline">["planned"][number] }) {
  const { connection } = useRuntime()
  const [open, setOpen] = useState(false)
  const [at, setAt] = useState("")
  const change = useCommand("change_task", { success: "Queue updated" })
  const id = Number(task.id.replace("task:", ""))
  const atMs = at ? new Date(at).getTime() : NaN
  const off = change.isPending || !connection.reachable
  /** Cancels the task, starts it now or moves it to the chosen time. */
  const send = (action: "cancel" | "run_now" | "move") =>
    change.mutate({ task_id: id, action, ...(action === "move" ? { when_ts: new Date(atMs).toISOString() } : {}) }, { onSuccess: () => setOpen(false) })
  return (
    <>
      <Button variant="ghost" size="xs" onClick={() => setOpen(true)}>Change</Button>
      <Surface
        open={open}
        onOpenChange={setOpen}
        title="Change this task"
        description={task.reason ?? "A task in the queue"}
        footer={<>
          {task.source !== "trade_review" && <Button variant="destructive" disabled={off} onClick={() => send("cancel")}>Cancel task</Button>}
          <Button variant="outline" disabled={off} onClick={() => send("run_now")}>Run now</Button>
          <Button disabled={off || !(atMs > Date.now())} onClick={() => send("move")}>Save time</Button>
        </>}
      >
        <Field>
          <FieldLabel htmlFor={`task-time-${id}`}>New time</FieldLabel>
          <Input id={`task-time-${id}`} type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          <FieldDescription>In your time zone.{task.source === "agent" && task.ticker ? ` A buy of ${task.ticker} still unfilled is cancelled when this check starts.` : ""}</FieldDescription>
        </Field>
      </Surface>
    </>
  )
}
