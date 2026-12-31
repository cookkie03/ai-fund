/** Settings → Accounts, one account: the model providers it can call. */
import { useState } from "react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { useAccountAction, type Account } from "@/features/accounts/api"

type Draft = { name: string; base_url: string; model: string; api_key: string; is_default: boolean }
const EMPTY: Draft = { name: "", base_url: "", model: "", api_key: "", is_default: false }

/** The table of endpoints, with editing in place and a form to add one. */
export function Endpoints({ account, test }: { account: Account; test: (target: string) => void }) {
  const save = useAccountAction("saveEndpoint", "LLM endpoint saved")
  const remove = useAccountAction("removeEndpoint", "LLM endpoint removed")
  const [editing, setEditing] = useState<Draft | null>(null)
  const [added, setAdded] = useState<Draft>(EMPTY)

  /** What is sent for a draft; an empty key keeps the saved one. */
  const input = (d: Draft) => ({
    id: account.id, name: d.name.trim(), base_url: d.base_url, api_key: d.api_key || undefined, model: d.model || undefined, is_default: d.is_default,
  })
  /** Saves the new endpoint of the form. */
  const addEndpoint = () => save.mutate(input(added), { onSuccess: () => setAdded(EMPTY) })
  /** Saves the row being edited. */
  const updateEndpoint = () => editing && save.mutate(input(editing), { onSuccess: () => setEditing(null) })

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2"><h3 className="text-sm font-medium">LLM endpoints</h3></div>
      <div className="min-w-0 overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead><TableHead>Base URL</TableHead><TableHead className="w-32">Model</TableHead><TableHead className="w-24">Key last4</TableHead><TableHead className="w-16">Default</TableHead><TableHead className="w-28" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {editing ? (
            <TableRow>
              <TableCell><span className="font-medium">{editing.name}</span></TableCell>
              <TableCell><Input value={editing.base_url} onChange={(e) => setEditing({ ...editing, base_url: e.target.value })} /></TableCell>
              <TableCell><Input value={editing.model} onChange={(e) => setEditing({ ...editing, model: e.target.value })} /></TableCell>
              <TableCell><Input type="password" value={editing.api_key} onChange={(e) => setEditing({ ...editing, api_key: e.target.value })} /></TableCell>
              <TableCell><label className="flex items-center"><input type="checkbox" checked={editing.is_default} onChange={(e) => setEditing({ ...editing, is_default: e.target.checked })} /><span className="sr-only">Default</span></label></TableCell>
              <TableCell className="text-right flex gap-1"><Button variant="outline" size="xs" onClick={updateEndpoint}>Save</Button><Button variant="outline" size="xs" onClick={() => setEditing(null)}>Cancel</Button></TableCell>
            </TableRow>
          ) : (
            account.llm_endpoints.map((e) => (
              <TableRow key={e.name}>
                <TableCell><span className="font-medium">{e.name}</span></TableCell>
                <TableCell className="max-w-64"><span className="block truncate font-mono text-xs" title={e.base_url}>{e.base_url}</span></TableCell>
                <TableCell className="max-w-56"><span className="block truncate text-muted-foreground" title={e.model ?? undefined}>{e.model ?? "—"}</span></TableCell>
                <TableCell><span className="text-xs font-mono text-muted-foreground">{e.key_last4 ?? "—"}</span></TableCell>
                <TableCell>{e.is_default ? <Badge variant="secondary">Default</Badge> : "—"}</TableCell>
                <TableCell className="text-right flex gap-1">
                  <Button variant="outline" size="xs" onClick={() => setEditing({ name: e.name, base_url: e.base_url, model: e.model ?? "", api_key: "", is_default: e.is_default })}>Edit</Button>
                  <Button variant="outline" size="xs" onClick={() => remove.mutate({ id: account.id, name: e.name })}>Delete</Button>
                  <Button variant="outline" size="xs" onClick={() => test(`llm:${e.name}`)}>Test</Button>
                </TableCell>
              </TableRow>
            ))
          )}
          {account.llm_endpoints.length === 0 && !editing && (
            <TableRow><TableCell colSpan={6} className="text-xs text-muted-foreground text-center py-2">No LLM endpoints yet.</TableCell></TableRow>
          )}
        </TableBody>
      </Table>
      </div>
      {!editing && (
        <div className="grid gap-2 md:grid-cols-5">
          <Field className="col-span-2"><FieldLabel className="text-xs">Name</FieldLabel><Input value={added.name} onChange={(e) => setAdded({ ...added, name: e.target.value })} placeholder="e.g. openrouter" /></Field>
          <Field className="col-span-2"><FieldLabel className="text-xs">Base URL</FieldLabel><Input value={added.base_url} onChange={(e) => setAdded({ ...added, base_url: e.target.value })} placeholder="https://..." /></Field>
          <Field><FieldLabel className="text-xs">Model</FieldLabel><Input value={added.model} onChange={(e) => setAdded({ ...added, model: e.target.value })} placeholder="model" /></Field>
          <Field><FieldLabel className="text-xs">API key</FieldLabel><Input type="password" value={added.api_key} onChange={(e) => setAdded({ ...added, api_key: e.target.value })} placeholder="key" /></Field>
          <Field className="flex items-end"><label className="flex items-center gap-2"><input type="checkbox" checked={added.is_default} onChange={(e) => setAdded({ ...added, is_default: e.target.checked })} /><span className="text-xs">Default</span></label></Field>
          <Button size="sm" onClick={addEndpoint} disabled={!added.name.trim() || !added.base_url.trim() || save.isPending}>Add</Button>
        </div>
      )}
    </section>
  )
}
