/** Settings → Accounts, one account: the keys of the data vendors and the keys with a free name. */
import { useState } from "react"
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/ds/ui/accordion"
import { Button } from "@/ds/ui/button"
import { Field, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { ScrollArea } from "@/ds/ui/scroll-area"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { useAccountAction, useVendors, type Account } from "@/features/accounts/api"

/** The same rules as the program, so a wrong name is explained before it is sent. */
const KEY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const RESERVED_PREFIXES = ["ALPACA_", "LLM_", "AI_FUND_", "OPENBB_"]

/** Why a custom key name is not accepted, or null. */
function nameError(name: string): string | null {
  if (!KEY_NAME.test(name)) return "Invalid name: start with a letter, then letters, digits or underscores (max 64 chars)."
  if (RESERVED_PREFIXES.some((p) => name.toUpperCase().startsWith(p))) return "Reserved name: must not start with ALPACA_, LLM_, AI_FUND_ or OPENBB_."
  return null
}

/** A copy of the typed values without one of them. */
const without = (values: Record<string, string>, key: string) => Object.fromEntries(Object.entries(values).filter(([k]) => k !== key))

/** The keys of the data vendors. They are never shown, only their last four characters. */
export function VendorKeys({ account }: { account: Account }) {
  const vendorsQ = useVendors()
  const save = useAccountAction("saveVendorKey", "Vendor credential saved")
  const remove = useAccountAction("removeVendorKey", "Vendor credential removed")
  const [values, setValues] = useState<Record<string, string>>({})
  const [search, setSearch] = useState("")
  const vendors = vendorsQ.data ?? []
  // Vendors that match the search, by vendor name or by the name of a field.
  const wanted = search.toLowerCase()
  const filteredVendors = vendors
    .map((v) => (v.vendor.toLowerCase().includes(wanted) ? v : { ...v, fields: v.fields.filter((f) => f.name.toLowerCase().includes(wanted)) }))
    .filter((v) => v.fields.length > 0)

  /** Saves the typed key, then empties its box. */
  const saveKey = (field: string) =>
    save.mutate({ id: account.id, field, value: values[field] }, { onSuccess: () => setValues((v) => without(v, field)) })

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-medium">Vendor credentials</h3>
        <Input
          className="ml-auto w-44 text-xs"
          placeholder="Search vendors or fields…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {!vendorsQ.data ? (
        <p className="text-xs text-muted-foreground">{vendorsQ.isPending ? "Loading…" : "The data vendors could not be loaded."}</p>
      ) : vendors.length === 0 ? (
        <p className="text-xs text-muted-foreground">No data vendor needs a key.</p>
      ) : (
        <ScrollArea className="h-[320px] flex flex-col gap-1">
          <Accordion>
            {filteredVendors.map((v) => (
              <AccordionItem key={v.vendor} value={v.vendor}>
                <AccordionTrigger className="text-xs font-medium">
                  {v.vendor} ({v.fields.length} field{v.fields.length === 1 ? "" : "s"} · {v.commands} commands)
                </AccordionTrigger>
                <AccordionContent className="px-2">
                  <div className="grid gap-2 md:grid-cols-[1fr_auto_auto]">
                    {v.fields.map((f) => {
                      const cred = account.vendor_credentials.find((c) => c.field === f.name)
                      const last4 = cred?.last4 ? `•••• ${cred.last4}` : "—"
                      const set = cred?.last4 != null
                      return (
                        <Field key={f.name} className="col-span-2 md:col-span-1">
                          <div className="flex items-center gap-2">
                            <FieldLabel className="text-xs">
                              {f.name}{f.required ? <span className="text-xs text-destructive ml-1">*</span> : ""}
                            </FieldLabel>
                            <span className="ml-auto text-xs text-muted-foreground">{set ? last4 : "not set"}</span>
                          </div>
                          <Input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            value={values[f.name] ?? ""}
                            onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                            placeholder={set ? "leave empty to keep" : f.required ? "required" : "optional"}
                          />
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={!values[f.name]}
                              onClick={() => saveKey(f.name)}
                            >
                              {set ? "Replace" : "Save"}
                            </Button>
                            {set && <Button variant="outline" size="xs" onClick={() => remove.mutate({ id: account.id, field: f.name })}>Delete</Button>}
                          </div>
                        </Field>
                      )
                    })}
                  </div>
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </ScrollArea>
      )}
    </section>
  )
}

/** Keys with a free name, for programs the account runs. */
export function CustomKeys({ account }: { account: Account }) {
  const save = useAccountAction("saveCustomKey", "Custom key saved")
  const remove = useAccountAction("removeCustomKey", "Custom key removed")
  const [values, setValues] = useState<Record<string, string>>({})
  const [name, setName] = useState("")
  const [value, setValue] = useState("")
  const [error, setError] = useState("")

  /** Saves a new value for an existing key, then empties its box. */
  const replaceKey = (key: string) =>
    save.mutate({ id: account.id, name: key, value: values[key] }, { onSuccess: () => setValues((v) => without(v, key)) })

  /** Adds the key of the form, if its name is accepted. */
  const addKey = () => {
    const wrong = nameError(name.trim())
    if (wrong) return setError(wrong)
    save.mutate({ id: account.id, name: name.trim(), value }, { onSuccess: () => { setName(""); setValue("") } })
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2"><h3 className="text-sm font-medium">Custom keys</h3></div>
      <p className="text-xs text-muted-foreground">
        Free-name secret keys exposed to the account runtime under their own name (never logged). Names:
        <code className="font-mono text-xs">[A-Za-z][A-Za-z0-9_]{'{'}0,63{'}'}</code>, cannot start with
        <code className="font-mono text-xs">ALPACA_</code>, <code className="font-mono text-xs">LLM_</code>,
        <code className="font-mono text-xs">AI_FUND_</code> or <code className="font-mono text-xs">OPENBB_</code>.
      </p>
      <div className="grid gap-2 md:grid-cols-[1fr_1fr_auto] items-end">
        <Field>
          <FieldLabel className="text-xs">Name</FieldLabel>
          <Input value={name} onChange={(e) => { setName(e.target.value); setError("") }} placeholder="e.g. my_feed" />
        </Field>
        <Field>
          <FieldLabel className="text-xs">Value</FieldLabel>
          <Input type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} placeholder="value" />
        </Field>
        <Button onClick={addKey} disabled={save.isPending || !name.trim() || !value.trim()}>
          {save.isPending ? "Adding…" : "Add key"}
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead><TableHead className="w-32">Last4</TableHead><TableHead>Value</TableHead><TableHead className="w-48" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {account.custom_keys.map((ck) => (
              <TableRow key={ck.name}>
                <TableCell><span className="font-medium">{ck.name}</span></TableCell>
                <TableCell><span className="text-xs font-mono text-muted-foreground">{ck.last4 ? `•••• ${ck.last4}` : "—"}</span></TableCell>
                <TableCell>
                  <Input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={values[ck.name] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [ck.name]: e.target.value }))}
                    placeholder="leave empty to keep"
                  />
                </TableCell>
                <TableCell className="text-right flex gap-1">
                  <Button variant="outline" size="xs" disabled={!values[ck.name]} onClick={() => replaceKey(ck.name)}>Replace</Button>
                  <Button variant="outline" size="xs" onClick={() => remove.mutate({ id: account.id, name: ck.name })}>Delete</Button>
                </TableCell>
              </TableRow>
            ))}
            {account.custom_keys.length === 0 && (
              <TableRow><TableCell colSpan={4} className="text-xs text-muted-foreground text-center py-2">No custom keys yet.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </section>
  )
}
