/** Settings → Accounts: the list of trading accounts. */
import { useState } from "react"
import { Edit2Icon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/ds/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Skeleton } from "@/ds/ui/skeleton"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { ToneBadge } from "@/ds/identity/status-badge"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { AccountSheet } from "@/app/settings/account-sheet"
import { useDraft } from "@/app/settings/draft"
import { CreateAccountDialog } from "@/app/settings/new-account"
import { SettingsGroup } from "@/app/settings/setting-row"
import { useAccountAction, useAccounts, type Account } from "@/features/accounts/api"
import { useRuntime } from "@/lib/runtime/provider"
import { cn } from "cn"

const STATUS: Record<Account["status"], { label: string; tone: Parameters<typeof ToneBadge>[0]["tone"] }> = {
  running: { label: "Running", tone: "success" },
  stopped: { label: "Stopped", tone: "muted" },
  needs_setup: { label: "Needs setup", tone: "warning" },
  error: { label: "Error", tone: "destructive" },
}

/** The accounts as cards, the dialogs to add, edit and delete one, and who approves its orders. */
export default function AccountsSection() {
  const q = useAccounts()
  const accounts = q.data ?? []
  const { connection } = useRuntime()
  const approval = useDraft().items.get("approval_mode")
  const check = useAccountAction("test")

  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<Account | null>(null)
  const edited = accounts.find((a) => a.id === editing)

  /** Tries one key or connection of an account and shows the answer. */
  const test = (id: string, target: string) =>
    check.mutate({ id, target }, { onSuccess: (result) => (result.ok ? toast.success(result.detail) : toast.error(result.detail)) })

  if (q.isPending) return <Skeleton className="h-64" />

  if (readFailed(q)) return <NotLoaded what="The accounts" query={q} className="border py-10" />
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
        <Button className="self-start" onClick={() => setCreating(true)}>Add account</Button>
        <CreateAccountDialog open={creating} onOpenChange={setCreating} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex justify-end">
        <Button variant="outline" onClick={() => setCreating(true)}>Add account</Button>
      </div>
      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {accounts.map((a) => (
          <AccountCard key={a.id} account={a} reachable={connection.reachable} testing={check.isPending} test={() => test(a.id, "broker")} onEdit={() => setEditing(a.id)} onDelete={() => setDeleting(a)} />
        ))}
      </div>
      <CreateAccountDialog open={creating} onOpenChange={setCreating} />
      {edited && <AccountSheet account={edited} onClose={() => setEditing(null)} test={(target) => test(edited.id, target)} />}
      {deleting && <DeleteAccountDialog account={deleting} onClose={() => setDeleting(null)} />}
      {approval && (
        <div className="flex flex-col gap-2">
          <SettingsGroup title="Order approval" items={[approval]} />
          <p className="px-3 text-xs text-muted-foreground">For the account selected in the sidebar. A change takes effect after you press Restart account on its card.</p>
        </div>
      )}
    </div>
  )
}

/** One account card: name, status, broker, restart + test. */
function AccountCard({ account, reachable, testing, test, onEdit, onDelete }: {
  account: Account
  reachable: boolean
  testing: boolean
  test: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const s = STATUS[account.status]
  const broker = account.broker
  const last4 = broker?.key_last4 ? `•••• ${broker.key_last4}` : "—"
  const restart = useAccountAction("restart", "Account restarted")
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
      <CardFooter className="flex flex-wrap items-center gap-2">
        <Button variant={account.pending_restart ? "default" : "outline"} size="xs" onClick={() => restart.mutate({ id: account.id })} disabled={!reachable || restart.isPending}>
          {account.pending_restart ? <><RefreshCwIcon className="size-3.5" /> Restart to apply</> : <><RefreshCwIcon className="size-3.5" /> Restart account</>}
        </Button>
        <Button variant="outline" size="xs" onClick={test} disabled={!reachable || testing}>Test broker</Button>
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="icon-sm" onClick={onEdit} aria-label={`Edit ${account.name}`}><Edit2Icon className="size-4" /></Button>
          <Button variant="destructive" size="icon-sm" onClick={onDelete} aria-label={`Delete ${account.name}`}><Trash2Icon className="size-4" /></Button>
        </div>
      </CardFooter>
    </Card>
  )
}

/** Deleting asks to type the name of the account. */
function DeleteAccountDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const remove = useAccountAction("remove", "Account deleted")
  const [typed, setTyped] = useState("")
  const confirmOk = typed.trim() === account.name
  return (
    <Surface open onOpenChange={(o) => !o && onClose()} title="Delete account" description="This stops the runtime and keeps the account's database file on disk. The account can't be restored from here."
      footer={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button variant="destructive" disabled={!confirmOk || remove.isPending} onClick={() => remove.mutate({ id: account.id }, { onSuccess: onClose })}>Delete account</Button></>}>
      <div className="flex flex-col gap-4">
        <p className="text-sm">Type the account name <span className="font-mono">"{account.name}"</span> to confirm deletion.</p>
        <Field>
          <FieldLabel htmlFor="delete-acct-name">Type the name</FieldLabel>
          <Input id="delete-acct-name" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <FieldDescription className={cn("text-sm", confirmOk ? "text-success" : "text-destructive")}>
            {confirmOk ? "Confirmed — ready to delete." : `Type “${account.name}” to confirm.`}
          </FieldDescription>
        </Field>
      </div>
    </Surface>
  )
}
