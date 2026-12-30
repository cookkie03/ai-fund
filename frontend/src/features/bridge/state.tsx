/** The state of the Assistant shared by every page: the open conversation, messages on their way and the page context. */
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { matchPath, useLocation } from "react-router-dom";
import { tickerOf } from "@/lib/authors";
import { resolveActor } from "@/ds/identity/agent-avatar";
import { CommandRefused, errorText, RuntimeError, type ReadAnswer } from "@/lib/runtime/client";
import { useCommand, useRead } from "@/lib/runtime/hooks";
import { useRuntime } from "@/lib/runtime/provider";

const CURRENT_KEY = "cockpit.bridge.conversation";

/** The page the user is on when writing: lets the Assistant read "this" without asking. */
export type BridgeContext = NonNullable<ReadAnswer<"bridge_conversation">["messages"][number]["context"]>;

/** Live turn state from `bridge.status` events, per conversation. */
export type LiveTurn = { status: "thinking" | "tool" | "idle"; tool: string | null; at: number };

/** A message the user sent that the conversation read does not show yet. */
export type PendingSend = { key: string; conversationId: number | null; text: string; context: BridgeContext | null; failed: string[] | null };

type SendOpts = { conversationId?: number | null; context?: BridgeContext | null };

type BridgeState = {
  /** null = a new conversation not created yet. */
  currentId: number | null;
  select: (id: number | null) => void;
  /** The page's context, attached to every message sent from the side panel. */
  pageContext: BridgeContext | null;
  contextLabel: (c: BridgeContext | null) => string | null;
  live: Record<number, LiveTurn>;
  pending: PendingSend[];
  sending: boolean;
  send: (text: string, opts?: SendOpts) => Promise<number | null>;
  retry: (key: string) => void;
  discard: (key: string) => void;
  /** Text to put in the composer (the shell's "write to an agent"). */
  seed: { text: string; nonce: number } | null;
  seedComposer: (text: string) => void;
};

const Ctx = createContext<BridgeState | null>(null);

/** The conversation that was open the last time, if the browser remembers one. */
function loadCurrent(): number | null {
  try {
    const raw = localStorage.getItem(CURRENT_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

const PAGE_LABEL: Record<string, string> = { markets: "Markets", instrument: "Instrument", portfolio: "Portfolio", decisions: "Decisions", agents: "Agents", news: "News", settings: "Settings", home: "Home", assistant: "Assistant" };

/** A page context in words, for example "Agents · Risk Analyst"; null when there is nothing to say. */
function contextLabel(c: BridgeContext | null): string | null {
  if (!c) return null;
  const page = PAGE_LABEL[c.page] ?? c.page;
  if (c.ref?.type === "agent") return `${page} · ${resolveActor(c.ref.id).name}`;
  if (c.ref?.type === "briefing_item") return c.ticker ? `Briefing · ${c.ticker}` : "Briefing";
  if (c.ref && c.ref.type !== "ticker") return `${page} · ${c.ref.type} ${c.ref.id}`;
  if (c.ticker) return `${page} · ${c.ticker}`;
  return c.page === "assistant" ? null : page;
}

/** What the current address says the user is looking at; null on the Assistant page itself. */
function useRouteContext(): BridgeContext | null {
  const { pathname, search } = useLocation();
  return useMemo(() => {
    if (pathname.startsWith("/assistant")) return null;
    if (pathname.startsWith("/markets")) {
      const t = new URLSearchParams(search).get("t")?.toUpperCase() ?? null;
      return { page: "markets", ticker: t, ref: t ? { type: "ticker", id: t } : null };
    }
    const tk = matchPath("/instrument/:symbol", pathname);
    if (tk?.params.symbol) {
      const t = tk.params.symbol.toUpperCase();
      return { page: "instrument", ticker: t, ref: { type: "ticker", id: t } };
    }
    const ag = matchPath("/agents/:agent", pathname);
    if (ag?.params.agent) return { page: "agents", ticker: tickerOf(ag.params.agent), ref: { type: "agent", id: ag.params.agent } };
    return { page: pathname.split("/")[1] || "home", ticker: null, ref: null };
  }, [pathname, search]);
}

/** Holds the Assistant's state for the whole app, so it survives a change of page. */
export function BridgeProvider({ children }: { children: ReactNode }) {
  const { onEvent } = useRuntime();
  const queries = useQueryClient();
  const [currentId, setCurrentId] = useState<number | null>(loadCurrent);
  const [live, setLive] = useState<Record<number, LiveTurn>>({});
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [seed, setSeed] = useState<BridgeState["seed"]>(null);
  const pageContext = useRouteContext();
  const list = useRead("bridge_conversations", { limit: 100, archived: false }, { every: 30 });
  const current = useRead("bridge_conversation", { id: currentId ?? undefined, limit: 100 }, { every: 30, enabled: currentId !== null });
  const gone = current.error instanceof RuntimeError && current.error.status === 404;

  /** Opens a conversation (null: a new one) and remembers it in this browser. */
  const select = useCallback((id: number | null) => {
    setCurrentId(id);
    try {
      if (id === null) localStorage.removeItem(CURRENT_KEY);
      else localStorage.setItem(CURRENT_KEY, String(id));
    } catch {
      /* storage unavailable */
    }
  }, []);

  // A remembered conversation that no longer exists (other account, deleted DB) falls back to the latest.
  useEffect(() => {
    if (!gone || !list.data) return;
    select(list.data.find((c) => c.id !== currentId)?.id ?? null);
  }, [gone, list.data, currentId, select]);

  // bridge.status: "thinking" → "tool" (with the tool's name) → "idle", per conversation.
  useEffect(
    () =>
      onEvent((e) => {
        if (e.type !== "bridge.status") return;
        const id = Number(e.data.conversation_id);
        if (!Number.isFinite(id)) return;
        const status = e.data.status === "thinking" || e.data.status === "tool" ? e.data.status : "idle";
        const tool = typeof e.data.tool === "string" && e.data.tool ? e.data.tool : null;
        setLive((m) => ({ ...m, [id]: { status, tool, at: Date.now() } }));
      }),
    [onEvent],
  );

  const say = useCommand("bridge_say", { toastError: false });
  const { mutateAsync } = say;

  /** Sends one message, showing it as pending until the conversation has it, or as failed with the reason. */
  const run = useCallback(
    async (p: PendingSend): Promise<number | null> => {
      setPending((list) => [...list.filter((x) => x.key !== p.key), { ...p, failed: null }]);
      try {
        const { conversation_id: id } = await mutateAsync({ conversation_id: p.conversationId, text: p.text, context: p.context });
        if (p.conversationId === null) {
          setPending((list) => list.map((x) => (x.key === p.key ? { ...x, conversationId: id } : x)));
          select(id);
        }
        // Wait for the conversation to show the message before dropping the pending copy.
        await queries.invalidateQueries({ queryKey: ["bridge_conversation"] });
        setPending((list) => list.filter((x) => x.key !== p.key));
        return id;
      } catch (error) {
        const reasons = error instanceof CommandRefused && error.reasons.length ? error.reasons : [errorText(error)];
        setPending((list) => list.map((x) => (x.key === p.key ? { ...x, failed: reasons } : x)));
        return null;
      }
    },
    [mutateAsync, queries, select],
  );

  /** Sends a new message to the open conversation, or to the one in `opts`. */
  const send = useCallback(
    (text: string, opts: SendOpts = {}) =>
      run({ key: crypto.randomUUID(), conversationId: opts.conversationId === undefined ? currentId : opts.conversationId, text, context: opts.context ?? null, failed: null }),
    [run, currentId],
  );

  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const value = useMemo<BridgeState>(
    () => ({
      currentId,
      select,
      pageContext,
      contextLabel,
      live,
      pending,
      sending: say.isPending,
      send,
      retry: (key) => {
        const p = pendingRef.current.find((x) => x.key === key);
        if (p) void run(p);
      },
      discard: (key) => setPending((list) => list.filter((x) => x.key !== key)),
      seed,
      seedComposer: (text) => setSeed({ text, nonce: Date.now() }),
    }),
    [currentId, select, pageContext, live, pending, say.isPending, send, run, seed],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The Assistant's shared state; only inside `BridgeProvider`. */
export function useBridge(): BridgeState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useBridge outside BridgeProvider");
  return ctx;
}
