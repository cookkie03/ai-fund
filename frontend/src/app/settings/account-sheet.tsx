/** Settings → Accounts, one account: rename it, change its broker, endpoints and keys. */
import { useState } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { Endpoints } from "@/app/settings/account-endpoints"
import { CustomKeys, VendorKeys } from "@/app/settings/account-keys"
import { BrokerUrlField } from "@/app/settings/new-account"
import { useAccountAction, type Account } from "@/features/accounts/api"
import type { AccountChanges } from "@/lib/runtime/client"

/** Name and broker of one account, then its endpoints and keys. It exists only while open. */
export function AccountSheet({ account, onClose, test }: {
  account: Account
  onClose: () => void
  test: (target: string) => void
}) {
  const change = useAccountAction("change", "Account saved")
  const restart = useAccountAction("restart", "Account restarted")
  const [name, setName] = useState(account.name)
  const [brokerUrl, setBrokerUrl] = useState(account.broker?.url ?? "")
  const [brokerKey, setBrokerKey] = useState("")
  const [brokerSecret, setBrokerSecret] = useState("")

  /** Saves only what was changed; an empty key keeps the saved one. */
  const save = () => {
    const changes: AccountChanges = {}
    if (name !== account.name) changes.name = name.trim()
    if (brokerUrl !== (account.broker?.url ?? "")) changes.broker_url = brokerUrl
    if (brokerKey !== "") changes.broker_key = brokerKey
    if (brokerSecret !== "") changes.broker_secret = brokerSecret
    if (Object.keys(changes).length === 0) return
    change.mutate({ id: account.id, ...changes }, { onSuccess: () => { setBrokerKey(""); setBrokerSecret("") } })
  }

  return (
    <Surface open onOpenChange={(o) => !o && onClose()} wide className="sm:max-w-4xl" title={`Edit account · ${account.name}`} description="Keys and secrets are write-only: leave them empty to keep the current values."
      footer={<><Button variant="outline" onClick={onClose}>Done</Button><Button disabled={change.isPending} onClick={save}>{change.isPending ? "Saving…" : "Save changes"}</Button></>}>
      <div className="flex min-w-0 flex-col gap-5 px-4">
        <Field>
          <FieldLabel htmlFor="sheet-acct-name">Name</FieldLabel>
          <Input id="sheet-acct-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <BrokerUrlField id="sheet-broker-url" url={brokerUrl} onChange={setBrokerUrl} help="Change the broker base URL only if you move the account to another broker environment." />
        <div className="grid gap-4 md:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="sheet-broker-key">Broker API key</FieldLabel>
            <Input id="sheet-broker-key" type="text" value={brokerKey} onChange={(e) => setBrokerKey(e.target.value)} placeholder="Leave empty to keep" />
            <FieldDescription className="text-left">Write-only. The full key is never shown again.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="sheet-broker-secret">Broker secret</FieldLabel>
            <Input id="sheet-broker-secret" type="password" autoComplete="off" spellCheck={false} value={brokerSecret} onChange={(e) => setBrokerSecret(e.target.value)} placeholder="Leave empty to keep" />
            <FieldDescription className="text-left">Write-only. The full secret is never shown again.</FieldDescription>
          </Field>
        </div>

        <Endpoints account={account} test={test} />
        <VendorKeys account={account} />
        <CustomKeys account={account} />

        {account.pending_restart && (
          <div className="rounded-lg border border-warning/20 bg-warning/5 p-3 flex items-start gap-3">
            <span className="text-warning">Changes apply after restart</span>
            <Button variant="destructive" size="sm" onClick={() => restart.mutate({ id: account.id })} disabled={restart.isPending}>Restart account</Button>
          </div>
        )}
      </div>
    </Surface>
  )
}
