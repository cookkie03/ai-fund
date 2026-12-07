import { useState, type FormEvent } from "react"
import { AfMark } from "@/ds/identity/af-mark"
import { Button } from "@/ds/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/ds/ui/card"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { useAuth } from "./auth-provider"

const MIN_LENGTH = 10

/** Sign in and create account share one small card: the only screen before the cockpit. */
export function AuthScreen({ mode }: { mode: "login" | "signup" }) {
  const { signup, login } = useAuth()
  const [isSignup, setIsSignup] = useState(mode === "signup")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [accountName, setAccountName] = useState("")
  const [brokerUrl, setBrokerUrl] = useState("https://paper-api.alpaca.markets")
  const [brokerKey, setBrokerKey] = useState("")
  const [brokerSecret, setBrokerSecret] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const preset = (u: string) => { setBrokerUrl(u) }

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (isSignup) {
      if (username.length < 3) return setError("Username must be at least 3 characters.")
      if (!/^[A-Za-z0-9_.-]+$/.test(username)) return setError("Invalid username: letters, digits, underscore, dot, hyphen only.")
      if (password.length < MIN_LENGTH) return setError(`Use at least ${MIN_LENGTH} characters.`)
      if (password !== confirm) return setError("The passwords don't match.")
      if (!accountName.trim()) return setError("Account name is required.")
      if (!brokerUrl.trim()) return setError("Broker URL is required.")
    } else {
      if (!username.trim()) return setError("Username is required.")
      if (!password) return setError("Password is required.")
    }
    setBusy(true)
    try {
      if (isSignup) {
        await signup({
          username,
          password,
          account_name: accountName.trim(),
          broker_url: brokerUrl,
          broker_key: brokerKey,
          broker_secret: brokerSecret,
        })
      } else {
        await login(username, password)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (msg.includes("Too many")) setError("Too many attempts. Wait a minute and try again.")
      else if (isSignup) setError(msg || "Couldn't create account.")
      else setError("Invalid username or password.")
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <AfMark className="mb-2 size-8" />
          <CardTitle>{isSignup ? "Create account" : "Sign in"}</CardTitle>
          <CardDescription>
            {isSignup
              ? "Create your account with a broker connection. You'll add an LLM endpoint next."
              : "Enter your username and password."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="username">Username</FieldLabel>
                <Input id="username" autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="yourname" />
                {isSignup && <FieldDescription>3–40 characters, letters, digits, underscore, dot, hyphen.</FieldDescription>}
              </Field>
              <Field>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  autoComplete={isSignup ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                {isSignup && <FieldDescription>At least {MIN_LENGTH} characters.</FieldDescription>}
              </Field>
              {isSignup && (
                <>
                  <Field>
                    <FieldLabel htmlFor="confirm">Confirm password</FieldLabel>
                    <Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="account-name">Account name</FieldLabel>
                    <Input id="account-name" value={accountName} onChange={(e) => setAccountName(e.target.value)} placeholder="e.g. Main paper account" />
                    <FieldDescription>1–60 characters, must be unique.</FieldDescription>
                  </Field>
                  <Field>
                    <div className="flex flex-col gap-2">
                      <FieldLabel>Broker URL</FieldLabel>
                      <div className="flex items-center gap-2">
                        <Input id="broker-url" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)} placeholder="https://paper-api.alpaca.markets" />
                        <Button variant="outline" size="sm" type="button" onClick={() => preset("https://paper-api.alpaca.markets")}>Paper</Button>
                        <Button variant="outline" size="sm" type="button" onClick={() => preset("https://api.alpaca.markets")}>Live</Button>
                      </div>
                      <FieldDescription className="text-left">Paper suggested. A live URL trades real money.</FieldDescription>
                    </div>
                  </Field>
                  <div className="grid gap-4 md:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="broker-key">API key</FieldLabel>
                      <Input id="broker-key" type="text" value={brokerKey} onChange={(e) => setBrokerKey(e.target.value)} placeholder="Key" />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="broker-secret">Secret key</FieldLabel>
                      <Input id="broker-secret" type="password" autoComplete="off" spellCheck={false} value={brokerSecret} onChange={(e) => setBrokerSecret(e.target.value)} placeholder="Secret" />
                    </Field>
                  </div>
                </>
              )}
              {error && <FieldError>{error}</FieldError>}
              <Button type="submit" disabled={busy || !password || !username || (isSignup && (!accountName || !brokerUrl))}>
                {busy
                  ? (isSignup ? "Creating…" : "Signing in…")
                  : isSignup
                  ? "Create account"
                  : "Sign in"}
              </Button>
              {!isSignup && (
                <div className="flex items-center justify-between">
                  <FieldDescription>Don't have an account? <button type="button" className="underline" onClick={() => setIsSignup(true)}>Create one</button></FieldDescription>
                  <FieldDescription>Forgot it? Create an empty <code>reset-password</code> file in the data volume and restart.</FieldDescription>
                </div>
              )}
              {isSignup && (
                <FieldDescription>Already have an account? <button type="button" className="underline" onClick={() => setIsSignup(false)}>Sign in</button></FieldDescription>
              )}
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
