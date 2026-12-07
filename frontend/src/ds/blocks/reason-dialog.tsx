import * as React from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Textarea } from "@/ds/ui/textarea"
import { Surface } from "@/ds/blocks/capital-dialogs"

/** A one-field dialog for actions that need a written reason (reject an order, remove from the watchlist…); a bottom sheet on phone. */
export function ReasonDialog({ open, onOpenChange, title, description, confirmLabel, destructive, busy, minLength = 3, placeholder = "Required — the agents read it.", children, onSubmit }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: string; confirmLabel: string; destructive?: boolean; busy?: boolean; minLength?: number; placeholder?: string; children?: React.ReactNode; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = React.useState("")
  React.useEffect(() => { if (!open) setReason("") }, [open])
  return (
    <Surface open={open} onOpenChange={onOpenChange} title={title} description={description}
      footer={<><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant={destructive ? "destructive" : "default"} disabled={reason.trim().length < minLength || busy} onClick={() => onSubmit(reason.trim())}>{confirmLabel}</Button></>}>
      <div className="flex flex-col gap-4">
        {children}
        <Field><FieldLabel>Reason</FieldLabel><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={placeholder} /></Field>
      </div>
    </Surface>
  )
}
