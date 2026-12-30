/** The draft bar and the dialog that checks the changes and applies them with a reason. */
import { useEffect, useState } from "react"
import { ArrowRightIcon } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Checkbox } from "@/ds/ui/checkbox"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Skeleton } from "@/ds/ui/skeleton"
import { Textarea } from "@/ds/ui/textarea"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ToneBadge } from "@/ds/identity/status-badge"
import { useDraft } from "@/app/settings/draft"
import { fmtValue } from "@/features/settings/values"
import { errorText } from "@/lib/runtime/client"
import { useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"

/** The draft bar (ST3): count, Discard, Review and apply. */
export function DraftBar() {
  const { changes, invalid, discard, setReviewOpen } = useDraft()
  const { connection } = useRuntime()
  const n = changes.length + invalid.length
  if (!n) return null
  return (
    <div className="pointer-events-none sticky bottom-0 z-20 flex justify-center pt-3 pb-4">
      <div role="region" aria-label="Unsaved changes" className="pointer-events-auto flex w-full max-w-xl items-center gap-2 rounded-xl bg-popover py-2 pr-2 pl-4 shadow-lg ring-1 ring-foreground/10">
        <span className="min-w-0 flex-1 truncate text-sm"><span className="font-medium">{changes.length} {changes.length === 1 ? "change" : "changes"}</span>{invalid.length > 0 && <span className="text-destructive"> · {invalid.length} to fix</span>}</span>
        <Button variant="ghost" size="sm" onClick={() => discard()}>Discard</Button>
        <Button size="sm" disabled={!changes.length || invalid.length > 0 || !connection.reachable} onClick={() => setReviewOpen(true)}>Review and apply</Button>
      </div>
    </div>
  )
}

/** The agent a setting belongs to, for example "risk analyst"; null for the other settings. */
const agentOf = (key: string) => (key.startsWith("agents.") ? key.split(".")[1].replace(/_/g, " ") : null)

/** Review (ST3): the program checks every value first; before → after; one required reason; capital asks for explicit confirmation. */
export function ReviewDialog() {
  const { changes, reviewOpen, setReviewOpen, discard } = useDraft()
  const { connection } = useRuntime()
  const preview = useCommand("update_settings", { toastError: false })
  const save = useCommand("update_settings", {
    toastError: false,
    success: (_data, input) => (Object.keys(input.changes).length === 1 ? "Setting updated" : `${Object.keys(input.changes).length} settings updated`),
  })
  const [reason, setReason] = useState("")
  const [capitalOk, setCapitalOk] = useState(false)
  const values = Object.fromEntries(changes.map((c) => [c.item.key, c.value]))
  const valuesText = JSON.stringify(values)
  const capital = changes.some((c) => c.item.capital)

  // Asks the program what the change would do, each time the dialog opens or the values change.
  useEffect(() => {
    if (!reviewOpen) return
    save.reset()
    preview.mutate({ changes: values, reason: "preview", dry_run: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewOpen, valuesText])

  const checked = preview.data && "warnings" in preview.data ? preview.data : null
  const canSend = !!checked && reason.trim().length >= 5 && (!capital || capitalOk) && connection.reachable && !save.isPending

  /** Saves the changes and empties their part of the draft. */
  const submit = () =>
    save.mutate(
      { changes: values, reason: reason.trim(), confirm: capital && capitalOk },
      { onSuccess: () => { discard(changes.map((c) => c.item.key)); setReason(""); setCapitalOk(false); setReviewOpen(false) } },
    )

  return (
    <Surface open={reviewOpen} onOpenChange={setReviewOpen} wide title={`Review ${changes.length === 1 ? "the change" : `${changes.length} changes`}`} description="The program checks every value before saving. Each version is recorded with you as the author, the reason and the values before and after."
      footer={<><Button variant="outline" onClick={() => setReviewOpen(false)}>Keep editing</Button><Button disabled={!canSend} onClick={submit}>{save.isPending ? "Applying…" : "Apply"}</Button></>}>
      <div className="flex flex-col gap-4">
        {preview.isPending && <Skeleton className="h-24" />}
        {preview.error && <p role="alert" className="text-sm text-destructive">Refused: {errorText(preview.error)}. Fix or undo it on the page, then review again.</p>}
        <ul className="flex flex-col gap-1.5" aria-label="Changes">
          {changes.map(({ item, value }) => (
            <li key={item.key} className="flex flex-col gap-1 rounded-lg bg-muted px-3 py-2.5">
              <span className="flex flex-wrap items-center gap-x-2 text-sm">
                <span className="font-medium">{item.label}</span>
                {agentOf(item.key) && <span className="text-muted-foreground capitalize">{agentOf(item.key)}</span>}
                <span className="ml-auto inline-flex items-center gap-1.5 tabular-nums text-muted-foreground">{fmtValue(item, item.value)}<ArrowRightIcon className="size-3" /><span className="text-foreground">{fmtValue(item, value)}</span></span>
              </span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                {item.apply === "restart" ? <ToneBadge tone="warning">From the next restart</ToneBadge> : <span>Applies now, from the next cycle</span>}
                {item.capital && <ToneBadge tone="outline">Capital</ToneBadge>}
              </span>
            </li>
          ))}
        </ul>
        {checked?.warnings.map((w) => <Alert key={w}><AlertDescription>{w}</AlertDescription></Alert>)}
        <Field>
          <FieldLabel htmlFor="settings-reason">Reason</FieldLabel>
          <Textarea id="settings-reason" rows={2} value={reason} placeholder="e.g. More frequent cycles in the first hour of the session" onChange={(e) => setReason(e.target.value)} />
          <FieldDescription>Required, at least 5 characters. It stays in the history.</FieldDescription>
        </Field>
        {capital && (
          <label className="flex items-start gap-3 rounded-lg border p-3 text-sm">
            <Checkbox checked={capitalOk} onCheckedChange={(v) => setCapitalOk(v === true)} className="mt-0.5" />
            <span><span className="font-medium">I confirm a change that touches capital.</span> <span className="text-muted-foreground">It changes who approves orders before they reach the broker. The Risk Gate stays sovereign in every mode.</span></span>
          </label>
        )}
        {save.error && <Alert variant="destructive"><AlertTitle>Not saved</AlertTitle><AlertDescription>{errorText(save.error)}</AlertDescription></Alert>}
      </div>
    </Surface>
  )
}
