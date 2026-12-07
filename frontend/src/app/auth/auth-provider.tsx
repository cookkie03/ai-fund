import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"

export type AuthStatus = "unknown" | "setup" | "login" | "authenticated"

interface AuthCtx {
  status: AuthStatus
  /** First run: create the cockpit password and sign in (backward compat). */
  setup: (password: string) => Promise<void>
  /** Sign up: create account + user + session. */
  signup: (payload: { username: string; password: string; account_name: string; broker_url: string; broker_key: string; broker_secret: string }) => Promise<void>
  /** Sign in with username and password. */
  login: (username: string, password: string) => Promise<void>
  /** Change password for the authenticated user. */
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>
  logout: () => Promise<void>
  /** The API answered 401: the session is gone, ask for the password again. */
  expire: () => void
  /** Current username when authenticated. */
  username: string | null
  /** Current account_id when authenticated. */
  accountId: string | null
}

const Ctx = createContext<AuthCtx | null>(null)

/** The static demo has no backend: provide inert auth values so shared components render. */
const DEMO_AUTH: AuthCtx = {
  status: "authenticated",
  setup: async () => undefined,
  signup: async () => undefined,
  login: async () => undefined,
  changePassword: async () => undefined,
  logout: async () => undefined,
  expire: () => undefined,
  username: "demo",
  accountId: "acc_demo_paper",
}

async function post(path: string, body?: unknown) {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { detail?: unknown }
    throw new Error(typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`)
  }
  return res.json()
}

/** Gates the cockpit behind first-run setup and login. Not used by the demo build. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("unknown")
  const [username, setUsername] = useState<string | null>(null)
  const [accountId, setAccountId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch("/v1/auth/status", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((d: { setup_required: boolean; authenticated: boolean; username?: string | null; account_id?: string | null }) => {
        if (!cancelled) {
          if (d.setup_required) {
            setStatus("setup")
          } else if (d.authenticated) {
            setStatus("authenticated")
            setUsername(d.username ?? null)
            setAccountId(d.account_id ?? null)
          } else {
            setStatus("login")
          }
        }
      })
      .catch(() => !cancelled && setStatus("login"))
    return () => {
      cancelled = true
    }
  }, [])

  const setup = useCallback(async (password: string) => {
    await post("/v1/auth/setup", { password })
    // After setup, fetch status to get username/account_id
    const d = await fetch("/v1/auth/status", { credentials: "same-origin" }).then(r => r.json())
    setStatus("authenticated")
    setUsername(d.username ?? "admin")
    setAccountId(d.account_id ?? null)
  }, [])

  const signup = useCallback(async (payload: { username: string; password: string; account_name: string; broker_url: string; broker_key: string; broker_secret: string }) => {
    await post("/v1/auth/signup", payload)
    const d = await fetch("/v1/auth/status", { credentials: "same-origin" }).then(r => r.json())
    setStatus("authenticated")
    setUsername(d.username ?? payload.username)
    setAccountId(d.account_id ?? null)
    // The new account has a broker but no LLM endpoint yet: land on Accounts to add one.
    window.history.replaceState(null, "", "/settings/accounts")
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    await post("/v1/auth/login", { username, password })
    const d = await fetch("/v1/auth/status", { credentials: "same-origin" }).then(r => r.json())
    setStatus("authenticated")
    setUsername(d.username ?? username)
    setAccountId(d.account_id ?? null)
  }, [])

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    await post("/v1/auth/password", { current_password: currentPassword, new_password: newPassword })
  }, [])

  const logout = useCallback(async () => {
    await post("/v1/auth/logout").catch(() => undefined)
    setStatus("login")
    setUsername(null)
    setAccountId(null)
  }, [])

  const expire = useCallback(() => setStatus((s) => (s === "authenticated" ? "login" : s)), [])

  return <Ctx.Provider value={{ status, setup, signup, login, changePassword, logout, expire, username, accountId }}>{children}</Ctx.Provider>
}

export function useAuth() {
  const ctx = useContext(Ctx)
  if (ctx) return ctx
  if (import.meta.env.VITE_DEMO === "1") return DEMO_AUTH
  throw new Error("useAuth outside AuthProvider")
}