import * as React from "react"
import { Button } from "@/ds/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/ds/ui/dialog"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Textarea } from "@/ds/ui/textarea"

/** A one-field dialog for actions that need a written reason (reject an order, remove from the watchlist…). */
export function ReasonDialog({ open, onOpenChange, title, description, confirmLabel, destructive, busy, onSubmit }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: string; confirmLabel: string; destructive?: boolean; busy?: boolean; onSubmit: (reason: string) => void }) {
  const [reason, setReason] = React.useState("")
  React.useEffect(() => { if (!open) setReason("") }, [open])
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{title}</DialogTitle>{description && <DialogDescription>{description}</DialogDescription>}</DialogHeader>
        <Field><FieldLabel>Reason</FieldLabel><Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Required — the agents read it." /></Field>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant={destructive ? "destructive" : "default"} disabled={reason.trim().length < 3 || busy} onClick={() => onSubmit(reason.trim())}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
