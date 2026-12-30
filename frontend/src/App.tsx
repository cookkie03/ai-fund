/** The app: sign-in, providers and page routes. */
import { lazy, Suspense, type ReactNode } from "react"
import { BrowserRouter, HashRouter, Navigate, Route, Routes, useParams } from "react-router-dom"
import { MotionConfig } from "motion/react"
import { ThemeProvider } from "next-themes"
import { Toaster } from "@/ds/ui/sonner"
import { TooltipProvider } from "@/ds/ui/tooltip"
import { BridgeProvider } from "@/features/bridge/state"
import { RuntimeProvider, DEMO } from "@/lib/runtime/provider"
import { AppShell } from "@/app/shell/app-shell"
import { PageMetaProvider } from "@/app/shell/page-meta"
import { UiStateProvider } from "@/app/ui-state"

import { AuthProvider, useAuth } from "@/app/auth/auth-provider"
import { AuthScreen, UnreachableScreen } from "@/app/auth/auth-screen"

/** A page loaded only when it is first shown. */
const named = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })))

const HomePage = named(() => import("@/app/pages/home"), "HomePage")
const PortfolioPage = named(() => import("@/app/pages/portfolio"), "PortfolioPage")
const DecisionsPage = named(() => import("@/app/pages/decisions"), "DecisionsPage")
const InstrumentPage = named(() => import("@/app/pages/instrument"), "InstrumentPage")
const MarketsPage = named(() => import("@/app/pages/markets"), "MarketsPage")
const AssistantPage = named(() => import("@/app/pages/assistant"), "AssistantPage")
const AgentsPage = named(() => import("@/app/pages/agents"), "AgentsPage")
const AgentDetailPage = named(() => import("@/app/pages/agent-detail"), "AgentDetailPage")
const NewsPage = named(() => import("@/app/pages/news"), "NewsPage")
const SettingsPage = named(() => import("@/app/pages/settings"), "SettingsPage")

/** A route's page, with an empty space while it loads. */
const page = (el: ReactNode) => <Suspense fallback={<div className="flex-1" aria-busy />}>{el}</Suspense>

/** The demo has no server: hash routing keeps every view reachable on GitHub Pages, including a
 * refresh or a shared link. The real cockpit keeps clean paths behind the engine's static server. */
const Router = { demo: HashRouter, live: BrowserRouter }

/** Sends the old `/ticker/...` address to the instrument page. */
function TickerRedirect() {
  const { symbol } = useParams()
  return <Navigate to={`/instrument/${symbol ?? ""}`} replace />
}

/** The page routes, rendered inside AppShell (sidebar layout). */
function PageRoutes() {
  return (
    <Routes>
      <Route path="/" element={page(<HomePage />)} />
      <Route path="/portfolio" element={page(<PortfolioPage />)} />
      <Route path="/decisions" element={page(<DecisionsPage />)} />
      <Route path="/instrument/:symbol" element={page(<InstrumentPage />)} />
      <Route path="/markets" element={page(<MarketsPage />)} />
      <Route path="/assistant" element={page(<AssistantPage />)} />
      <Route path="/agents" element={page(<AgentsPage />)} />
      <Route path="/agents/:agent" element={page(<AgentDetailPage />)} />
      <Route path="/news" element={page(<NewsPage />)} />
      <Route path="/settings" element={page(<SettingsPage />)} />
      <Route path="/settings/:section" element={page(<SettingsPage />)} />
      <Route path="/settings/keys" element={<Navigate to="/settings/accounts" replace />} />
      <Route path="/ticker/:symbol" element={<TickerRedirect />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

/** The full cockpit shell: router, providers, sidebar layout, page routes. */
function CockpitShell({ Shell, onUnauthorized, onLogout }: { Shell: typeof BrowserRouter | typeof HashRouter; onUnauthorized?: () => void; onLogout?: () => void }) {
  return (
    // The router wraps the RuntimeProvider: it navigates to /settings/accounts when no account exists.
    <Shell>
      <RuntimeProvider onUnauthorized={onUnauthorized}>
        <TooltipProvider>
          <MotionConfig reducedMotion="user">
            <UiStateProvider>
              <BridgeProvider>
                <PageMetaProvider>
                  <AppShell onLogout={onLogout}>
                    <PageRoutes />
                  </AppShell>
                </PageMetaProvider>
              </BridgeProvider>
            </UiStateProvider>
          </MotionConfig>
        </TooltipProvider>
        <Toaster position="bottom-right" />
      </RuntimeProvider>
    </Shell>
  )
}

/** Real cockpit: first-run setup, then login, then the app. */
function AuthedContent({ Shell }: { Shell: typeof BrowserRouter | typeof HashRouter }) {
  const { status, logout, expire } = useAuth()
  if (status === "unknown") return <div className="min-h-svh bg-background" aria-busy />
  if (status === "unreachable") return <UnreachableScreen />
  if (status !== "authenticated") return <AuthScreen mode={status} />
  return <CockpitShell Shell={Shell} onUnauthorized={expire} onLogout={() => void logout()} />
}

/** The root of the app. */
export function App() {
  const Shell = DEMO ? Router.demo : Router.live

  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      {DEMO ? (
        <CockpitShell Shell={Shell} />
      ) : (
        <AuthProvider>
          <AuthedContent Shell={Shell} />
        </AuthProvider>
      )}
    </ThemeProvider>
  )
}
