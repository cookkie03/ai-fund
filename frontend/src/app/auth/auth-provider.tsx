/** Whether the user is signed in, and how to sign in and out. */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"

export type AuthStatus = "unknown" | "unreachable" | "setup" | "login" | "authenticated"

/** How long before asking again a program that did not answer. */
const RETRY_MS = 5000

interface AuthCtx {
  status: AuthStatus
  /** First run: create the cockpit password and sign in. */
  setup: (password: string) => Promise<void>
  login: (password: string) => Promise<void>
  logout: () => Promise<void>
  /** The API answered 401: the session is gone, ask for the password again. */
  expire: () => void
  /** Ask the program again after it did not answer. */
  retry: () => void
}

const Ctx = createContext<AuthCtx | null>(null)

/** Sends a sign-in request; throws with the reason the program gives. */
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
  const [attempt, setAttempt] = useState(0)
  /** Checks the session again. */
  const retry = useCallback(() => setAttempt((a) => a + 1), [])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    fetch("/v1/auth/status", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((d: { setup_required: boolean; authenticated: boolean }) => {
        if (!cancelled) setStatus(d.setup_required ? "setup" : d.authenticated ? "authenticated" : "login")
      })
      // No answer is not "signed out": the password screen would only fail there.
      .catch(() => {
        if (cancelled) return
        setStatus("unreachable")
        timer = setTimeout(retry, RETRY_MS)
      })
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [attempt, retry])

  /** Creates the first password, which also signs in. */
  const setup = useCallback(async (password: string) => {
    await post("/v1/auth/setup", { password })
    setStatus("authenticated")
  }, [])
  /** Signs in with the password. */
  const login = useCallback(async (password: string) => {
    await post("/v1/auth/login", { password })
    setStatus("authenticated")
  }, [])
  /** Signs out. */
  const logout = useCallback(async () => {
    await post("/v1/auth/logout").catch(() => undefined)
    setStatus("login")
  }, [])
  /** Goes back to the sign-in screen when a request says the session ended. */
  const expire = useCallback(() => setStatus((s) => (s === "authenticated" ? "login" : s)), [])

  return <Ctx.Provider value={{ status, setup, login, logout, expire, retry }}>{children}</Ctx.Provider>
}

/** The sign-in state; only inside `AuthProvider`. */
export function useAuth() {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error("useAuth outside AuthProvider")
  return ctx
}
