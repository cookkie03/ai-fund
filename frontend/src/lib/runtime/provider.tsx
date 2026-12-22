import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { RuntimeClient, RuntimeError } from "./client";
import { DemoRuntimeClient } from "./demo-client";
import { subscribeEvents, type StreamStatus } from "./sse";
import type { Health, RuntimeEvent } from "./types";
import { AccountsClient } from "@/features/accounts/api";
import { demoTargets } from "@/features/accounts/demo";
import type { AccountStatus } from "@/features/accounts/types";

/** The public GitHub Pages build: synthetic data, no Runtime, no network. */
export const DEMO = import.meta.env.VITE_DEMO === "1";

/** One Runtime per broker account. The backend has no registry: the list is frontend config. */
export type RuntimeTarget = { id: string; url: string; label?: string };

function readTargets(): RuntimeTarget[] {
  const raw = import.meta.env.VITE_COCKPIT_RUNTIMES as string | undefined;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as RuntimeTarget[];
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch {
      console.warn("VITE_COCKPIT_RUNTIMES is not valid JSON; using the local Runtime");
    }
  }
  return [{ id: "local", url: "" }];
}

const STORAGE_KEY = "cockpit.runtime";

type Connection = {
  /** Runtime answered the last health check. */
  reachable: boolean;
  /** Health has never loaded yet. */
  booting: boolean;
  stream: StreamStatus;
  /** Epoch ms of the last proof the data is current (health answer or live event). */
  lastSyncAt: number | null;
  /** Epoch ms of the last event received over SSE. */
  lastEventAt: number | null;
};

type Ctx = {
  targets: RuntimeTarget[];
  target: RuntimeTarget;
  selectTarget: (id: string) => void;
  client: RuntimeClient;
  health: Health | undefined;
  connection: Connection;
  /** True in the static demo build: data is synthetic and no command reaches a Runtime. */
  demo: boolean;
  /** Subscribe to every live event (after the replay). */
  onEvent: (fn: (e: RuntimeEvent) => void) => () => void;
};

const RuntimeCtx = createContext<Ctx | null>(null);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, err) => !(err instanceof RuntimeError && !err.unreachable && err.status && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

/** The timeline shows these events, or the tasks and rules they change. */
const TIMELINE_EVENTS = /^(task|cycle|proposal|order|trade|halt|runtime|watchlist|settings)\./;

/** The map of an analysis is drawn from the messages, tool calls, proposal and order these events announce. */
const ANALYSIS_EVENTS = /^(cycle|message|chat|tool|proposal|order)\./;

/** Which reads an event makes stale. Keys are query-key prefixes. */
function keysFor(type: string): string[][] {
  const keys = readsOf(type);
  if (TIMELINE_EVENTS.test(type)) keys.push(["timeline"]);
  if (ANALYSIS_EVENTS.test(type)) keys.push(["analysis_map"]);
  return keys;
}

function readsOf(type: string): string[][] {
  if (type.startsWith("order.")) return [["orders"], ["inbox"], ["pf", "trades"]];
  if (type.startsWith("trade.")) return [["trades"], ["orders"], ["portfolio"], ["pf"]];
  if (type === "portfolio.updated") return [["portfolio"], ["equity"], ["pf"]];
  if (type === "position.changed") return [["portfolio"], ["trades"], ["pf"]];
  if (type === "risk_limits.updated") return [["pf", "risk"], ["cfg", "riskGateRules"], ["inbox"]];
  if (type.startsWith("annotation.")) return [["annotations"]];
  if (type === "watchlist.changed" || type === "watchlist.added" || type === "watchlist.removed") return [["watchlist"], ["watchlist_activity"]];
  if (type === "halt.changed") return [["health"], ["orders"], ["pf", "summary"]];
  if (type === "inbox.changed") return [["inbox"]];
  if (type === "portfolio.synced") return [["portfolio"], ["equity"], ["pf"]];
  if (type === "message.appended" || type === "chat.message") return [["cycles"], ["ticker_state"], ["office", "chat"], ["office", "topics"], ["office", "agents"]];
  if (type.startsWith("cycle.")) return [["cycles"], ["ticker_state"], ["office", "agents"], ["office", "topics"]];
  if (type.startsWith("task.")) return [["office", "agents"]];
  if (type.startsWith("tool.")) return [["office", "tools"], ["office", "agents"], ["office", "usage"]];
  if (type === "agent.status") return [["office", "agents"]];
  if (type === "agent.run_finished") return [["office", "agents"], ["office", "usage"], ["cfg", "health"]];
  if (type === "dossier.updated") return [["dossier"], ["dossier_history"], ["dossiers"]];
  if (type.startsWith("proposal.")) return [["proposals"], ["dossier"], ["dossiers"], ["dossier_history"], ["office", "agents"]];
  if (type === "data.refreshed") return [["bars"], ["indicators"]];
  if (type === "settings.updated") return [["cfg", "settings"], ["cfg", "agents"], ["cfg", "health"]];
  if (type === "prompt.updated") return [["cfg", "prompt"], ["cfg", "agents"]];
  if (type === "secret.updated") return [["cfg", "secrets"], ["cfg", "health"]];
  if (type === "health.changed") return [["cfg", "health"], ["cfg", "backups"]];
  if (type === "bridge.message") return [["bridge", "conversation"], ["bridge", "conversations"]];
  if (type === "bridge.action") return [["bridge", "conversation"], ["bridge", "conversations"], ["bridge", "actions"]];
  if (type === "bridge.conversation") return [["bridge", "conversations"], ["bridge", "conversation"]];
  if (type === "bridge.status") return [["bridge", "conversations"]];
  if (type === "briefing.updated") return [["bridge", "briefing"]];
  return [];
}

function RuntimeSession({ target, targets, selectTarget, onUnauthorized, children }: { target: RuntimeTarget; targets: RuntimeTarget[]; selectTarget: (id: string) => void; onUnauthorized?: () => void; children: ReactNode }) {
  const qc = useQueryClient();
  const client = useMemo<RuntimeClient>(
    () => (DEMO ? new DemoRuntimeClient(() => void qc.invalidateQueries()) : new RuntimeClient(target.url, onUnauthorized)),
    [qc, target.url, onUnauthorized],
  );
  const listeners = useRef(new Set<(e: RuntimeEvent) => void>());
  const [stream, setStream] = useState<StreamStatus>("connecting");
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);

  const healthQ = useQuery({
    queryKey: ["health", target.id],
    queryFn: client.health,
    refetchInterval: DEMO ? false : 10_000,
    retry: false,
  });

  const reachable = healthQ.isSuccess && !healthQ.isError;
  const startAfter = healthQ.data?.last_event_id ?? null;
  const streamStarted = startAfter !== null;

  useEffect(() => {
    // The demo has no stream: its data is already in memory and never changes on its own.
    if (!streamStarted || DEMO) return;
    return subscribeEvents({
      url: (after) => client.eventsUrl(after),
      initialAfter: startAfter,
      onStatus: (status) => {
        setStream(status);
        // Health counts the open streams: read it again once this one is open.
        if (status === "open") qc.invalidateQueries({ queryKey: ["cfg", "health"] });
      },
      onEvent: (event) => {
        setLastEventAt(Date.now());
        for (const key of keysFor(event.type)) qc.invalidateQueries({ queryKey: key });
        listeners.current.forEach((fn) => fn(event));
      },
    });
    // Reopen only when the account changes; replay covers everything else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, streamStarted]);

  const onEvent = useCallback((fn: (e: RuntimeEvent) => void) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);

  const healthAt = healthQ.isSuccess ? healthQ.dataUpdatedAt : null;
  const connection: Connection = {
    reachable: DEMO ? true : reachable,
    booting: DEMO ? false : healthQ.isPending,
    stream: DEMO ? "open" : stream,
    lastSyncAt: DEMO ? null : Math.max(healthAt ?? 0, lastEventAt ?? 0) || null,
    lastEventAt,
  };

  const value: Ctx = { targets, target, selectTarget, client, health: healthQ.data, connection, demo: DEMO, onEvent };
  return <RuntimeCtx.Provider value={value}>{children}</RuntimeCtx.Provider>;
}

/** The account the operator last selected, when it is still listed; otherwise the first one. */
function savedTargetId(targets: RuntimeTarget[]): string {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && targets.some((t) => t.id === saved)) return saved;
  } catch {
    /* storage unavailable */
  }
  return targets[0].id;
}

function rememberTargetId(id: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* storage unavailable */
  }
}

export function RuntimeProvider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized?: () => void }) {
  // --- Demo: synthetic targets, no network, no backend. ---
  if (DEMO) {
    const targets = useMemo(() => demoTargets(), []);
    const [targetId, setTargetId] = useState(() => savedTargetId(targets));
    const target = targets.find((t) => t.id === targetId) ?? targets[0];

    const selectTarget = useCallback((id: string) => {
      setTargetId(id);
      rememberTargetId(id);
      queryClient.clear();
    }, []);

    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeSession key={target.id} target={target} targets={targets} selectTarget={selectTarget} onUnauthorized={onUnauthorized}>
          {children}
        </RuntimeSession>
      </QueryClientProvider>
    );
  }

  // --- Live: targets come from the backend accounts list (GET /v1/accounts). ---
  // The list is rendered immediately from the local fallback so the shell stays usable, then
  // replaced by the backend accounts once they load (or kept as-is on a 404 / older backend).
  const [targets, setTargets] = useState<RuntimeTarget[]>(() => readTargets());
  /** Last-known status per account id, used to never drive data views from a non-running account. */
  const [statusById, setStatusById] = useState<Record<string, AccountStatus>>({});
  const [targetId, setTargetId] = useState(() => savedTargetId(targets));
  const navigate = useNavigate();

  useEffect(() => {
    let alive = true;
    const acct = new AccountsClient("", onUnauthorized);
    (async () => {
      try {
        const fetched = await acct.list();
        if (!alive) return;
        if (fetched.length === 0) {
          // No accounts: go to the empty-state page, keep a fallback target so the shell renders.
          navigate("/settings/accounts", { replace: true });
          return;
        }
        setTargets(fetched.map((a) => ({ id: a.id, url: a.runtime_base, label: a.name })));
        setStatusById(Object.fromEntries(fetched.map((a) => [a.id, a.status])));
      } catch {
        // 404 = older backend without the accounts endpoint: keep the sync fallback targets.
        // Any other error: also keep the fallback so the app stays usable.
      }
    })();
    return () => {
      alive = false;
    };
  }, [onUnauthorized, navigate]);

  // Re-resolve the selected account whenever the backend list changes. When the list is empty we
  // keep the current target (the app is navigating to /settings/accounts). A non-running account
  // is listed in the switcher but never drives data views: prefer a running account, falling back
  // to the first target only when none is running.
  useEffect(() => {
    if (targets.length === 0) return;
    const selectable = (t: RuntimeTarget) => {
      const s = statusById[t.id];
      // Unknown status (legacy local fallback) stays selectable.
      return s === undefined || s === "running";
    };
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && targets.some((t) => t.id === saved) && selectable(targets.find((t) => t.id === saved)!)) {
        setTargetId(saved);
        return;
      }
    } catch {
      /* storage unavailable */
    }
    const running = targets.find(selectable);
    setTargetId(running ? running.id : targets[0].id);
  }, [targets, statusById]);

  const target = targets.find((t) => t.id === targetId) ?? targets[0] ?? null;
  if (!target) return null;

  const selectTarget = useCallback((id: string) => {
    setTargetId(id);
    rememberTargetId(id);
    queryClient.clear();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <RuntimeSession key={target.id} target={target} targets={targets} selectTarget={selectTarget} onUnauthorized={onUnauthorized}>
        {children}
      </RuntimeSession>
    </QueryClientProvider>
  );
}

export function useRuntime(): Ctx {
  const ctx = useContext(RuntimeCtx);
  if (!ctx) throw new Error("useRuntime outside RuntimeProvider");
  return ctx;
}

/** Re-render every `ms` so relative ages stay true. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export const STALE_AFTER_MS = 30_000;
