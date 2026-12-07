/** Settings → Accounts: list, edit trading accounts, and change password. */
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { Edit2Icon, KeyIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ToneBadge } from "@/ds/identity/status-badge"
import {
  useAccounts,
  useVendors,
  type Account,
  type Vendor,
} from "@/features/accounts/hooks"
import {
  useDeleteAccount,
  useDeleteCustomKey,
  useDeleteLLMEndpoint,
  useDeleteVendorCredential,
  usePatchAccount,
  useRestartAccount,
  useTestAccount,
  useUpsertCustomKey,
  useUpsertLLMEndpoint,
  useUpsertVendorCredential,
} from "@/features/accounts/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/ds/ui/accordion"
import { ScrollArea } from "@/ds/ui/scroll-area"
import { cn } from "cn"
import { useAuth } from "@/app/auth/auth-provider"
import { toast } from "sonner"

const STATUS: Record<Account["status"], { label: string; tone: Parameters<typeof ToneBadge>[0]["tone"] }> = {
  running: { label: "Running", tone: "success" },
  stopped: { label: "Stopped", tone: "muted" },
  needs_setup: { label: "Needs setup", tone: "warning" },
  error: { label: "Error", tone: "destructive" },
}

export default function AccountsSection() {
  const q = useAccounts()
  const vendorsQ = useVendors()
  const accounts: Account[] = q.data ?? []
  const vendors = vendorsQ.data ?? []
  const { connection } = useRuntime()
  const { changePassword, username } = useAuth()

  const [editing, setEditing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null)
  const [deleteName, setDeleteName] = useState("")
  const [changingPassword, setChangingPassword] = useState(false)

  if (q.isPending) return <Skeleton className="h-64" />

  if (accounts.length === 0) {
    return (
      <div className="flex flex-col gap-6">
        <Empty className="w-full max-w-2xl">
          <EmptyHeader>
            <EmptyTitle>Create your first account</EmptyTitle>
            <EmptyDescription>
              Add a broker account to connect the Runtime to your broker and LLM providers. Every
              account gets its own runtime, database and settings.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
        <Button className="self-start" onClick={() => setChangingPassword(true)}>Change password</Button>
        <ChangePasswordDialog
          open={changingPassword}
          onOpenChange={setChangingPassword}
          onSuccess={() => setChangingPassword(false)}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {accounts.map((a) => (
          <AccountCard key={a.id} account={a} connection={connection} onEdit={() => setEditing(a.id)} onDelete={() => setDeleting({ id: a.id, name: a.name })} />
        ))}
      </div>
      {editing !== null && (
        <AccountSheet
          account={accounts.find((a) => a.id === editing)!}
          vendors={vendors}
          open={editing !== null}
          onOpenChange={(o) => { if (!o) setEditing(null) }}
        />
      )}
      {deleting && (
        <DeleteAccountDialog
          name={deleting.name}
          open={deleting !== null}
          onOpenChange={(o) => { if (!o) { setDeleting(null); setDeleteName("") } }}
          value={deleteName}
          onValueChange={setDeleteName}
          onConfirm={() => {
            setDeleting(null)
            setDeleteName("")
          }}
        />
      )}

      {/* Note about creating another account */}
      <Card size="sm" className="border-info bg-info/5">
        <CardContent className="pt-4">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>To run another broker account, sign out and create a new account.</span>
          </div>
        </CardContent>
      </Card>

      {/* Change password card */}
      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base font-semibold flex items-center gap-2">
              <KeyIcon className="size-4" />
              Change password
            </CardTitle>
            <Button variant="ghost" size="sm" onClick={() => setChangingPassword(true)}>
              Change
            </Button>
          </div>
        </CardHeader>
        <CardContent className="pt-0">
          <p className="text-sm text-muted-foreground">Signed in as <span className="font-mono">{username}</span></p>
        </CardContent>
      </Card>

      <ChangePasswordDialog
        open={changingPassword}
        onOpenChange={setChangingPassword}
        onSuccess={() => setChangingPassword(false)}
      />

      <SettingsGroup title="Order approval" items={[]} />
    </div>
  )
}

/** One account card: name, status, broker, restart + test. */
function AccountCard({
  account,
  connection,
  onEdit,
  onDelete,
}: {
  account: Account
  connection: { reachable: boolean }
  onEdit: () => void
  onDelete: () => void
}) {
  const s = STATUS[account.status]
  const broker = account.broker
  const last4 = broker?.key_last4 ? `•••• ${broker.key_last4}` : "—"
  const restartAcct = useRestartAccount()
  const testAcct = useTestAccount()
  return (
    <Card size="sm">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-base font-semibold">{account.name}</CardTitle>
          <ToneBadge tone={s.tone}>{s.label}</ToneBadge>
        </div>
        {account.status_detail && (
          <span className="text-xs text-muted-foreground">{account.status_detail}</span>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {account.missing.length > 0 && (
          <span className="text-xs text-muted-foreground">Missing: {account.missing.join(", ")}</span>
        )}
        {broker ? (
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Broker</span>
            <div className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col"><span className="font-mono text-xs truncate">{broker.url}</span><span className="text-xs text-muted-foreground">{broker.kind}</span></span>
              <span className="text-xs font-mono text-muted-foreground">{last4}</span>
            </div>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">No broker configured</span>
        )}
      </CardContent>
      <CardFooter className="flex items-center gap-2">
        <Button variant={account.pending_restart ? "default" : "outline"} size="xs" onClick={() => restartAcct.mutate(account.id)} disabled={!connection.reachable || restartAcct.isPending}>
          {account.pending_restart ? <><RefreshCwIcon className="size-3.5" /> Restarting…</> : <><RefreshCwIcon className="size-3.5" /> Restart account</>}
        </Button>
        <Button variant="outline" size="xs" onClick={() => testAcct.mutate({ id: account.id, target: "broker" })} disabled={!connection.reachable || testAcct.isPending}>Test broker</Button>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="icon-sm" onClick={onEdit} aria-label={`Edit ${account.name}`}><Edit2Icon className="size-4" /></Button>
          <Button variant="destructive" size="icon-sm" onClick={onDelete} aria-label={`Delete ${account.name}`}><Trash2Icon className="size-4" /></Button>
        </div>
      </CardFooter>
    </Card>
  )
}

/** Change password dialog. */
function ChangePasswordDialog({
  open,
  onOpenChange,
  onSuccess,
}: { open: boolean; onOpenChange: (o: boolean) => void; onSuccess: () => void }) {
  const { changePassword } = useAuth()
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const MIN_LENGTH = 10

  useEffect(() => {
    if (open) {
      setCurrentPassword("")
      setNewPassword("")
      setConfirmPassword("")
      setError(null)
    }
  }, [open])

  const submit = async () => {
    setError(null)
    if (currentPassword.length === 0) return setError("Current password is required.")
    if (newPassword.length < MIN_LENGTH) return setError(`New password must be at least ${MIN_LENGTH} characters.`)
    if (newPassword !== confirmPassword) return setError("The new passwords don't match.")
    setBusy(true)
    try {
      await changePassword(currentPassword, newPassword)
      toast.success("Password changed")
      onSuccess()
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (msg.includes("Current password")) setError("Current password is incorrect.")
      else setError("Couldn't change password.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Surface open={open} onOpenChange={onOpenChange} title="Change password" description="Enter your current password and a new one."
      footer={<><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={busy || !currentPassword || newPassword.length < 10 || newPassword !== confirmPassword} onClick={submit}>{busy ? "Changing…" : "Change password"}</Button></>}>
    <div className="flex flex-col gap-4">
      <Field>
        <FieldLabel htmlFor="current-password">Current password</FieldLabel>
        <Input id="current-password" type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoFocus />
      </Field>
      <Field>
        <FieldLabel htmlFor="new-password">New password</FieldLabel>
        <Input id="new-password" type="password" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
        <FieldDescription>At least {MIN_LENGTH} characters.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="confirm-password">Confirm new password</FieldLabel>
        <Input id="confirm-password" type="password" autoComplete="new-password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
      </Field>
      {error && <FieldError>{error}</FieldError>}
    </div>
  </Surface>
  )
}

/** Edit panel (sheet): rename, broker, LLM endpoints, vendor credentials. */
function AccountSheet({
  account,
  vendors,
  open,
  onOpenChange,
}: {
  account: Account
  vendors: Vendor[]
  open: boolean
  onOpenChange: (o: boolean) => void
}) {
  const patchAcct = usePatchAccount()
  const upsertLLM = useUpsertLLMEndpoint()
  const delLLM = useDeleteLLMEndpoint()
  const upsertVendor = useUpsertVendorCredential()
  const delVendor = useDeleteVendorCredential()
  const upsertCustomKey = useUpsertCustomKey()
  const delCustomKey = useDeleteCustomKey()
  const restartAcct = useRestartAccount()
  const testAcct = useTestAccount()

  const [name, setName] = useState(account.name)
  const [brokerUrl, setBrokerUrl] = useState(account.broker?.url ?? "")
  const [brokerKey, setBrokerKey] = useState("")
  const [brokerSecret, setBrokerSecret] = useState("")
  const [editingLLM, setEditingLLM] = useState<{ name: string; base_url: string; model: string; api_key: string; is_default: boolean } | null>(null)
  const [llmName, setLLMName] = useState("")
  const [llmBase, setLLMBase] = useState("")
  const [llmModel, setLLMModel] = useState("")
  const [llmKey, setLLMKey] = useState("")
  const [llmDefault, setLLMDefault] = useState(false)
  const [vendorValues, setVendorValues] = useState<Record<string, string>>({})
  const [vendorSearch, setVendorSearch] = useState("")
  // Custom keys: local draft values keyed by name, plus the add-form fields.
  const [customKeyValues, setCustomKeyValues] = useState<Record<string, string>>({})
  const [newKeyName, setNewKeyName] = useState("")
  const [newKeyValue, setNewKeyValue] = useState("")
  const [customKeyError, setCustomKeyError] = useState("")
  const [busy, setBusy] = useState(false)

  // Custom key name validation (matches the server contract).
  const CUSTOM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
  const RESERVED_KEY_PREFIXES = ["ALPACA_", "LLM_", "TRADING_AGENT_", "OPENBB_"]
  const validateCustomKeyName = (name: string): string | null => {
    const n = (name || "").trim()
    if (!CUSTOM_KEY_RE.test(n)) return "Invalid name: start with a letter, then letters, digits or underscores (max 64 chars)."
    if (RESERVED_KEY_PREFIXES.some((p) => n.toUpperCase().startsWith(p))) return "Reserved name: must not start with ALPACA_, LLM_, TRADING_AGENT_ or OPENBB_."
    return null
  }

  // Vendors that match the search (by vendor name or any of their field names).
  const filteredVendors = useMemo(() => {
    const s = vendorSearch.toLowerCase()
    const out: Vendor[] = []
    for (const v of vendors) {
      const matchVendor = v.vendor.toLowerCase().includes(s)
      const fields = matchVendor ? v.fields : v.fields.filter((f) => f.name.toLowerCase().includes(s))
      if (fields.length > 0) out.push({ ...v, fields })
    }
    return out
  }, [vendors, vendorSearch])

  useEffect(() => {
    if (open) {
      setName(account.name)
      setBrokerUrl(account.broker?.url ?? "")
      setBrokerKey("")
      setBrokerSecret("")
      setVendorValues({})
      setCustomKeyValues({})
      setNewKeyName("")
      setNewKeyValue("")
      setCustomKeyError("")
    }
  }, [open, account])

  const save = async () => {
    const payload: { name?: string; broker_url?: string; broker_key?: string; broker_secret?: string } = {}
    if (name !== account.name) payload.name = name.trim()
    if (brokerUrl !== (account.broker?.url ?? "")) payload.broker_url = brokerUrl
    if (brokerKey !== "") payload.broker_key = brokerKey
    if (brokerSecret !== "") payload.broker_secret = brokerSecret
    if (Object.keys(payload).length === 0) return
    setBusy(true)
    try {
      await patchAcct.mutateAsync({ id: account.id, payload })
    } catch {
      /* error toasted by mutation */
    } finally { setBusy(false) }
  }

  const restart = async () => {
    setBusy(true)
    try {
      await restartAcct.mutateAsync(account.id)
    } catch {
      /* error toasted by mutation */
    } finally { setBusy(false) }
  }

  // ---- LLM endpoints ----
  const addLLM = async () => {
    if (!llmName.trim() || !llmBase.trim()) return
    setBusy(true)
    try {
      await upsertLLM.mutateAsync({ id: account.id, name: llmName.trim(), payload: { base_url: llmBase, api_key: llmKey || undefined, model: llmModel || undefined, is_default: llmDefault } })
      setLLMName(""); setLLMBase(""); setLLMModel(""); setLLMKey(""); setLLMDefault(false)
    } catch {
      /* error toasted by mutation */
    } finally { setBusy(false) }
  }
  const updateLLM = async (e: { name: string; base_url: string; model: string; api_key: string; is_default: boolean }) => {
    setBusy(true)
    try {
      await upsertLLM.mutateAsync({ id: account.id, name: e.name, payload: { base_url: e.base_url, api_key: e.api_key || undefined, model: e.model || undefined, is_default: e.is_default } })
      setEditingLLM(null)
    } catch {
      /* error toasted by mutation */
    } finally { setBusy(false) }
  }
  const removeLLM = (name: string) => delLLM.mutate({ id: account.id, name })

  // ---- Vendor credentials ----
  const setVendor = (field: string, value: string) => setVendorValues((v) => ({ ...v, [field]: value }))
  const saveVendor = (field: string) => {
    const value = vendorValues[field]
    if (value === "") return
    setBusy(true)
    upsertVendor.mutate({ id: account.id, field, payload: { value } })
    setVendorValues((v) => { const n = { ...v }; delete n[field]; return n })
  }
  const removeVendor = (field: string) => {
    delVendor.mutate({ id: account.id, field })
  }

  // ---- Custom keys ----
  const setCustomKeyValue = (name: string, value: string) => setCustomKeyValues((v) => ({ ...v, [name]: value }))
  const saveCustomKey = (name: string) => {
    const value = customKeyValues[name]
    if (value === "") return
    setBusy(true)
    upsertCustomKey.mutate({ id: account.id, name, payload: { value } })
    setCustomKeyValues((v) => { const n = { ...v }; delete n[name]; return n })
  }
  const removeCustomKey = (name: string) => {
    delCustomKey.mutate({ id: account.id, name })
  }
  const addCustomKey = async () => {
    const err = validateCustomKeyName(newKeyName)
    if (err || !newKeyName.trim() || !newKeyValue.trim()) { setCustomKeyError(err || "Nome e valore richiesti."); return }
    setCustomKeyError("")
    setBusy(true)
    upsertCustomKey.mutate({ id: account.id, name: newKeyName.trim(), payload: { value: newKeyValue } })
    setNewKeyName(""); setNewKeyValue(""); setCustomKeyValues({})
  }

  return (
    <Surface open={open} onOpenChange={onOpenChange} wide title={`Edit account · ${account.name}`} description="Keys and secrets are write-only: leave them empty to keep the current values."
      footer={<><Button variant="outline" onClick={() => onOpenChange(false)}>Done</Button><Button disabled={busy} onClick={save}>{busy ? "Saving…" : "Save changes"}</Button></>}>
    <div className="flex flex-col gap-5 px-4">
      <Field>
        <FieldLabel htmlFor="sheet-acct-name">Name</FieldLabel>
        <Input id="sheet-acct-name" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field>
        <div className="flex flex-col gap-2">
          <FieldLabel htmlFor="sheet-broker-url">Broker URL</FieldLabel>
          <div className="flex items-center gap-2">
            <Input id="sheet-broker-url" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)} placeholder="https://paper-api.alpaca.markets" />
            <Button variant="outline" size="sm" onClick={() => setBrokerUrl("https://paper-api.alpaca.markets")}>Paper</Button>
            <Button variant="outline" size="sm" onClick={() => setBrokerUrl("https://api.alpaca.markets")}>Live</Button>
          </div>
          <FieldDescription className="text-left">Change the broker base URL only if you move the account to another broker environment.</FieldDescription>
        </div>
      </Field>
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

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2"><h3 className="text-sm font-medium">LLM endpoints</h3><Button size="xs" variant="outline" onClick={() => setEditingLLM(null)}>Add endpoint</Button></div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead><TableHead>Base URL</TableHead><TableHead className="w-32">Model</TableHead><TableHead className="w-24">Key last4</TableHead><TableHead className="w-16">Default</TableHead><TableHead className="w-28" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {editingLLM ? (
              <TableRow>
                <TableCell><Input value={editingLLM.name} onChange={(e) => setEditingLLM({ ...editingLLM, name: e.target.value })} /></TableCell>
                <TableCell><Input value={editingLLM.base_url} onChange={(e) => setEditingLLM({ ...editingLLM, base_url: e.target.value })} /></TableCell>
                <TableCell><Input value={editingLLM.model} onChange={(e) => setEditingLLM({ ...editingLLM, model: e.target.value })} /></TableCell>
                <TableCell><Input type="password" value={editingLLM.api_key} onChange={(e) => setEditingLLM({ ...editingLLM, api_key: e.target.value })} /></TableCell>
                <TableCell><label className="flex items-center"><input type="checkbox" checked={editingLLM.is_default} onChange={(e) => setEditingLLM({ ...editingLLM, is_default: e.target.checked })} /><span className="sr-only">Default</span></label></TableCell>
                <TableCell className="text-right flex gap-1"><Button variant="outline" size="xs" onClick={() => updateLLM(editingLLM)}>Save</Button><Button variant="outline" size="xs" onClick={() => setEditingLLM(null)}>Cancel</Button></TableCell>
              </TableRow>
            ) : (
              account.llm_endpoints.map((e) => (
                <TableRow key={e.name}>
                  <TableCell><span className="font-medium">{e.name}</span></TableCell>
                  <TableCell><span className="font-mono text-xs truncate">{e.base_url}</span></TableCell>
                  <TableCell><span className="text-muted-foreground">{e.model ?? "—"}</span></TableCell>
                  <TableCell><span className="text-xs font-mono text-muted-foreground">{e.key_last4 ?? "—"}</span></TableCell>
                  <TableCell>{e.is_default ? <Badge variant="secondary">Default</Badge> : "—"}</TableCell>
                  <TableCell className="text-right flex gap-1">
                    <Button variant="outline" size="xs" onClick={() => setEditingLLM({ name: e.name, base_url: e.base_url, model: e.model ?? "", api_key: "", is_default: e.is_default })}>Edit</Button>
                    <Button variant="outline" size="xs" onClick={() => removeLLM(e.name)}>Delete</Button>
                    <Button variant="outline" size="xs" onClick={() => testAcct.mutate({ id: account.id, target: `llm:${e.name}` })}>Test</Button>
                  </TableCell>
                </TableRow>
              ))
            )}
            {account.llm_endpoints.length === 0 && !editingLLM && (
              <TableRow><TableCell colSpan={6} className="text-xs text-muted-foreground text-center py-2">No LLM endpoints yet.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
        {!editingLLM && (
          <div className="grid gap-2 md:grid-cols-5">
            <Field className="col-span-2"><FieldLabel className="text-xs">Name</FieldLabel><Input value={llmName} onChange={(e) => setLLMName(e.target.value)} placeholder="e.g. openrouter" /></Field>
            <Field className="col-span-2"><FieldLabel className="text-xs">Base URL</FieldLabel><Input value={llmBase} onChange={(e) => setLLMBase(e.target.value)} placeholder="https://..." /></Field>
            <Field><FieldLabel className="text-xs">Model</FieldLabel><Input value={llmModel} onChange={(e) => setLLMModel(e.target.value)} placeholder="model" /></Field>
            <Field><FieldLabel className="text-xs">API key</FieldLabel><Input type="password" value={llmKey} onChange={(e) => setLLMKey(e.target.value)} placeholder="key" /></Field>
            <Field className="flex items-end"><label className="flex items-center gap-2"><input type="checkbox" checked={llmDefault} onChange={(e) => setLLMDefault(e.target.checked)} /><span className="text-xs">Default</span></label></Field>
            <Button size="sm" onClick={addLLM} disabled={!llmName.trim() || !llmBase.trim()}>Add</Button>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium">Vendor credentials</h3>
          <Input
            className="ml-auto w-44 text-xs"
            placeholder="Search vendors or fields…"
            value={vendorSearch}
            onChange={(e) => setVendorSearch(e.target.value)}
          />
        </div>
        {vendors.length === 0 ? (
          <p className="text-xs text-muted-foreground">No data vendors expose credentials.</p>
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
                              value={vendorValues[f.name] ?? ""}
                              onChange={(e) => setVendor(f.name, e.target.value)}
                              placeholder={set ? "leave empty to keep" : f.required ? "required" : "optional"}
                            />
                            <div className="flex justify-end gap-1">
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={!vendorValues[f.name]}
                                onClick={() => saveVendor(f.name)}
                              >
                                {set ? "Replace" : "Save"}
                              </Button>
                              {set && <Button variant="outline" size="xs" onClick={() => removeVendor(f.name)}>Delete</Button>}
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

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2"><h3 className="text-sm font-medium">Custom keys</h3></div>
        <p className="text-xs text-muted-foreground">
          Free-name secret keys exposed to the account runtime under their own name (never logged). Names:
          <code className="font-mono text-xs">[A-Za-z][A-Za-z0-9_]{'{'}0,63{'}'}</code>, cannot start with
          <code className="font-mono text-xs">ALPACA_</code>, <code className="font-mono text-xs">LLM_</code>,
          <code className="font-mono text-xs">TRADING_AGENT_</code> or <code className="font-mono text-xs">OPENBB_</code>.
        </p>
        <div className="grid gap-2 md:grid-cols-[1fr_1fr_auto] items-end">
          <Field>
            <FieldLabel className="text-xs">Name</FieldLabel>
            <Input value={newKeyName} onChange={(e) => setNewKeyName(e.target.value)} placeholder="e.g. my_feed" />
          </Field>
          <Field>
            <FieldLabel className="text-xs">Value</FieldLabel>
            <Input type="password" autoComplete="off" spellCheck={false} value={newKeyValue} onChange={(e) => setNewKeyValue(e.target.value)} placeholder="value" />
          </Field>
          <Button onClick={addCustomKey} disabled={busy || !newKeyName.trim() || !newKeyValue.trim() || !!customKeyError}>
            {busy ? "Adding…" : "Add key"}
          </Button>
        </div>
        {customKeyError && <p className="text-xs text-destructive">{customKeyError}</p>}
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
                      value={customKeyValues[ck.name] ?? ""}
                      onChange={(e) => setCustomKeyValue(ck.name, e.target.value)}
                      placeholder="leave empty to keep"
                    />
                  </TableCell>
                  <TableCell className="text-right flex gap-1">
                    <Button variant="outline" size="xs" disabled={!customKeyValues[ck.name]} onClick={() => saveCustomKey(ck.name)}>Replace</Button>
                    <Button variant="outline" size="xs" onClick={() => removeCustomKey(ck.name)}>Delete</Button>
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

      {account.pending_restart && (
        <div className="rounded-lg border border-warning/20 bg-warning/5 p-3 flex items-start gap-3">
          <span className="text-warning">Changes apply after restart</span>
          <Button variant="destructive" size="sm" onClick={restart} disabled={busy}>Restart account</Button>
        </div>
      )}
    </div>
  </Surface>
  )
}

/** Delete account: requires typing the account name to confirm. */
function DeleteAccountDialog({
  name,
  open,
  onOpenChange,
  value,
  onValueChange,
  onConfirm,
}: {
  name: string
  open: boolean
  onOpenChange: (o: boolean) => void
  value: string
  onValueChange: (v: string) => void
  onConfirm: () => void
}) {
  const delAcct = useDeleteAccount()
  const confirmOk = value.trim() === name
  const handleConfirm = () => {
    delAcct.mutate(name)
    onConfirm()
  }
  return (
    <Surface open={open} onOpenChange={onOpenChange} title="Delete account" description="This stops the runtime and keeps the account's database file on disk. The account can't be restored from here."
      footer={<><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="destructive" disabled={!confirmOk || delAcct.isPending} onClick={handleConfirm}>Delete account</Button></>}>
    <div className="flex flex-col gap-4">
      <p className="text-sm">Type the account name <span className="font-mono">"{name}"</span> to confirm deletion.</p>
      <Field>
        <FieldLabel htmlFor="delete-acct-name">Type the name</FieldLabel>
        <Input id="delete-acct-name" value={value} onChange={(e) => onValueChange(e.target.value)} disabled={!open} />
        <FieldDescription className={cn("text-sm", confirmOk ? "text-success" : "text-destructive")}>
          {confirmOk ? "Confirmed — ready to delete." : `Type “${name}” to confirm.`}
        </FieldDescription>
      </Field>
    </div>
  </Surface>
)

function SettingsGroup({ title, items }: { title: string; items: ReactNode[] }) {
  if (!items || items.length === 0) return null
  return (
    <section className="flex flex-col gap-1">
      <h3 className="px-3 text-sm font-medium text-muted-foreground">{title}</h3>
      <div className="flex flex-col rounded-xl border p-1">{items}</div>
    </section>
  )
}