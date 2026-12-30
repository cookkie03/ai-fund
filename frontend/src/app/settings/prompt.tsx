/** The prompt of one agent: the active text, its earlier versions and the editor of a new one. */
import { useState } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Textarea } from "@/ds/ui/textarea"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ReasonDialog } from "@/ds/blocks/reason-dialog"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge } from "@/ds/identity/status-badge"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { lineDiff } from "@/features/settings/line-diff"
import { fmtAge, fmtDateTime, parseTs } from "@/lib/format"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

/** The active prompt and the list of its versions, each of which can be restored. */
export function PromptPanel({ agent }: { agent: string }) {
  const { connection } = useRuntime()
  const promptQ = useRead("prompt", { agent })
  const historyQ = useRead("prompt_history", { agent, limit: 20 })
  const restore = useCommand("restore_prompt", { success: (_data, input) => `Version ${input.version} is active again` })
  const [editing, setEditing] = useState(false)
  const [restoring, setRestoring] = useState<number | null>(null)
  const prompt = promptQ.data
  const history = historyQ.data ?? []
  if (promptQ.isPending) return <Skeleton className="h-64" />
  if (!prompt) return <NotLoaded what="The prompt" query={promptQ} className="border py-10" />
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm"><span className="font-medium">Version {prompt.version}</span><span className="text-muted-foreground">{prompt.is_default ? " · default" : ""}{prompt.updated_ts ? ` · ${fmtDateTime(prompt.updated_ts)}` : ""}{prompt.reason ? ` · “${prompt.reason}”` : ""}</span></span>
        <Button size="sm" disabled={!connection.reachable} onClick={() => setEditing(true)}>New version</Button>
      </div>
      <pre className="max-h-96 overflow-auto rounded-xl border bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap">{prompt.text || "—"}</pre>
      {readFailed(historyQ) && <NotLoaded what="The earlier versions" query={historyQ} />}
      {history.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">Versions</h3>
          {history.map((h) => (
            <div key={h.version} className="flex items-center gap-3 border-t py-2 text-sm first:border-t-0">
              <span className="w-10 font-medium tabular-nums">v{h.version}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{h.reason || "—"}</span>
              <span className="hidden text-xs text-muted-foreground sm:inline">{resolveActor(h.actor).name} · {fmtAge(parseTs(h.ts))}</span>
              {h.version === prompt.version ? <ToneBadge tone="secondary">Active</ToneBadge> : <Button variant="ghost" size="xs" disabled={!connection.reachable} onClick={() => setRestoring(h.version)}>Restore</Button>}
            </div>
          ))}
        </section>
      )}
      {editing && <PromptEditor agent={agent} current={prompt.text} onClose={() => setEditing(false)} />}
      <ReasonDialog open={restoring !== null} onOpenChange={(o) => !o && setRestoring(null)} title={`Restore version ${restoring}`} description="It becomes the active prompt from the agent's next task." confirmLabel="Restore" minLength={5} placeholder="Why go back to this version" busy={restore.isPending} onSubmit={(reason) => restoring !== null && restore.mutate({ agent, version: restoring, reason }, { onSuccess: () => setRestoring(null) })} />
    </div>
  )
}

/** Write a new version, look at the difference, then save it. It exists only while open, so it starts fresh. */
function PromptEditor({ agent, current, onClose }: { agent: string; current: string; onClose: () => void }) {
  const save = useCommand("update_prompt", { success: "Prompt saved: it applies from the agent's next task" })
  const [text, setText] = useState(current)
  const [reason, setReason] = useState("")
  const [step, setStep] = useState<"edit" | "review">("edit")
  const changed = text.trim() !== current.trim()
  return (
    <Surface open onOpenChange={(o) => !o && onClose()} wide title={`New prompt version · ${resolveActor(agent).name}`} description={step === "edit" ? "Edit the text, then review the difference before saving." : "Lines removed and added against the active version."}
      footer={step === "edit" ? <><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={!changed || reason.trim().length < 5} onClick={() => setStep("review")}>Review</Button></> : <><Button variant="outline" onClick={() => setStep("edit")}>Back to editing</Button><Button disabled={save.isPending} onClick={() => save.mutate({ agent, text, reason: reason.trim() }, { onSuccess: onClose })}>Save version</Button></>}>
      {step === "edit" ? (
        <div className="flex flex-col gap-4">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={16} className="font-mono text-xs" aria-label="Prompt" />
          <Field><FieldLabel htmlFor="prompt-reason">Reason</FieldLabel><Input id="prompt-reason" value={reason} placeholder="What this version changes and why" onChange={(e) => setReason(e.target.value)} /><FieldDescription>Required, at least 5 characters.</FieldDescription></Field>
        </div>
      ) : (
        <pre className="max-h-[60vh] overflow-auto rounded-xl border font-mono text-xs leading-relaxed">
          {lineDiff(current, text).map((l, i) => <div key={i} className={cn("px-3 whitespace-pre-wrap", l.op === "add" && "bg-success/10", l.op === "del" && "bg-destructive/10 text-muted-foreground line-through")}>{l.op === "add" ? "+ " : l.op === "del" ? "− " : "  "}{l.text || " "}</div>)}
        </pre>
      )}
    </Surface>
  )
}
