/** Settings → Accounts: the dialog that adds a new account. */
import { useState } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { useAccountAction } from "@/features/accounts/api"

/** The address of the broker, with the two usual ones one click away. */
export function BrokerUrlField({ id, url, onChange, help }: { id: string; url: string; onChange: (url: string) => void; help: string }) {
  return (
    <Field>
      <div className="flex flex-col gap-2">
        <FieldLabel htmlFor={id}>Broker URL</FieldLabel>
        <div className="flex items-center gap-2">
          <Input id={id} value={url} onChange={(e) => onChange(e.target.value)} placeholder="https://paper-api.alpaca.markets" />
          <Button variant="outline" size="sm" onClick={() => onChange("https://paper-api.alpaca.markets")}>Paper</Button>
          <Button variant="outline" size="sm" onClick={() => onChange("https://api.alpaca.markets")}>Live</Button>
        </div>
        <FieldDescription className="text-left">{help}</FieldDescription>
      </div>
    </Field>
  )
}

/** The dialog that adds an account. */
export function CreateAccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const create = useAccountAction("create", "Account created")
  const [name, setName] = useState("")
  const [url, setUrl] = useState("")
  const [key, setKey] = useState("")
  const [secret, setSecret] = useState("")

  /** Creates the account, then empties the form. A refusal is shown and the form stays. */
  const submit = () =>
    create.mutate(
      { name: name.trim(), broker_url: url, broker_key: key, broker_secret: secret },
      { onSuccess: () => { setName(""); setUrl(""); setKey(""); setSecret(""); onOpenChange(false) } },
    )

  return (
    <Surface open={open} onOpenChange={onOpenChange} title="Add account" description="The account name is shown in the account switcher and on its cards."
      footer={<><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={create.isPending || !name.trim() || !url.trim()} onClick={submit}>{create.isPending ? "Creating…" : "Add account"}</Button></>}>
      <div className="flex flex-col gap-4">
        <Field>
          <FieldLabel htmlFor="acct-name">Account name</FieldLabel>
          <Input id="acct-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Main account" />
          <FieldDescription>1–60 characters, must be unique.</FieldDescription>
        </Field>
        <BrokerUrlField id="acct-broker-url" url={url} onChange={setUrl} help="Paper suggested. A live URL trades real money." />
        <div className="grid gap-4 md:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="acct-key">API key</FieldLabel>
            <Input id="acct-key" type="text" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Key" />
          </Field>
          <Field>
            <FieldLabel htmlFor="acct-secret">Secret key</FieldLabel>
            <Input id="acct-secret" type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="Secret" />
          </Field>
        </div>
      </div>
    </Surface>
  )
}
