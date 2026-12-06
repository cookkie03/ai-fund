import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"

export type AuthStatus = "unknown" | "setup" | "login" | "authenticated"

interface AuthCtx {
  status: AuthStatus
  /** First run: create the cockpit password and sign in. */
  setup: (password: string) => Promise<void>
  login: (password: string) => Promise<void>
  logout: () => Promise<void>
  /** The API answered 401: the session is gone, ask for the password again. */
  expire: () => void
}

const Ctx = createContext<AuthCtx | null>(null)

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
}

/** Gates the cockpit behind first-run setup and login. Not used by the demo build. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("unknown")

  useEffect(() => {
    let cancelled = false
    fetch("/v1/auth/status", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((d: { setup_required: boolean; authenticated: boolean }) => {
        if (!cancelled) setStatus(d.setup_required ? "setup" : d.authenticated ? "authenticated" : "login")
      })
      .catch(() => !cancelled && setStatus("login"))
    return () => {
      cancelled = true
    }
  }, [])

  const setup = useCallback(async (password: string) => {
    await post("/v1/auth/setup", { password })
    setStatus("authenticated")
  }, [])
  const login = useCallback(async (password: string) => {
    await post("/v1/auth/login", { password })
    setStatus("authenticated")
  }, [])
  const logout = useCallback(async () => {
    await post("/v1/auth/logout").catch(() => undefined)
    setStatus("login")
  }, [])
  const expire = useCallback(() => setStatus((s) => (s === "authenticated" ? "login" : s)), [])

  return <Ctx.Provider value={{ status, setup, login, logout, expire }}>{children}</Ctx.Provider>
}

export function useAuth() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error("useAuth outside AuthProvider")
  return ctx
}
