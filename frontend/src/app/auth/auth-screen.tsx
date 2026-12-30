/** The screens shown before the cockpit: first password, sign in, and program unreachable. */
import { useState, type FormEvent } from "react"
import { AfMark } from "@/ds/identity/af-mark"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { useAuth } from "./auth-provider"

const MIN_LENGTH = 10

/** First-run setup and login share one small card: the only screen before the cockpit. */
export function AuthScreen({ mode }: { mode: "setup" | "login" }) {
  const { setup, login } = useAuth()
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const isSetup = mode === "setup"

  /** Checks the password fields, then creates the password or signs in. */
  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (isSetup && password.length < MIN_LENGTH) return setError(`Use at least ${MIN_LENGTH} characters.`)
    if (isSetup && password !== confirm) return setError("The passwords don't match.")
    setBusy(true)
    try {
      await (isSetup ? setup(password) : login(password))
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      setError(msg.includes("Too many") ? "Too many attempts. Wait a minute and try again." : isSetup ? "Couldn't save the password." : "Wrong password.")
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <AfMark className="mb-2 size-8" />
          <CardTitle>{isSetup ? "Welcome to AI Fund" : "Sign in"}</CardTitle>
          <CardDescription>
            {isSetup ? "Create the password that protects this cockpit. You'll add accounts and keys next." : "Enter the cockpit password."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input id="password" type="password" autoFocus autoComplete={isSetup ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
                {isSetup && <FieldDescription>At least {MIN_LENGTH} characters.</FieldDescription>}
              </Field>
              {isSetup && (
                <Field>
                  <FieldLabel htmlFor="confirm">Confirm password</FieldLabel>
                  <Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                </Field>
              )}
              {error && <FieldError>{error}</FieldError>}
              <Button type="submit" disabled={busy || !password}>
                {busy ? (isSetup ? "Saving…" : "Signing in…") : isSetup ? "Create password" : "Sign in"}
              </Button>
              {!isSetup && (
                <FieldDescription>Forgot it? Create an empty <code>reset-password</code> file in the data volume and restart.</FieldDescription>
              )}
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

/** Shown instead of the sign-in while the program does not answer. */
export function UnreachableScreen() {
  const { retry } = useAuth()
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <AfMark className="mb-2 size-8" />
          <CardTitle>Runtime unreachable</CardTitle>
          <CardDescription>The cockpit can't reach the Runtime. It tries again every few seconds.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" onClick={retry}>Retry now</Button>
        </CardContent>
      </Card>
    </div>
  )
}
