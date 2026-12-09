// Development only. Answers the Bridge agent's reads and commands the Runtime does not expose yet
// (`bridge_conversations`, `bridge_conversation`, `bridge_actions`, `briefing`, `bridge_say`, `bridge_stop`,
// `bridge_rename_conversation`, `bridge_archive_conversation`, `bridge_action_decide`, `mark_briefing_seen`)
// with synthetic data shaped exactly like the binding contract in .scratch/assistant/handoff-backend.md,
// and simulates a turn's SSE events (`bridge.status`, `bridge.message`, `bridge.action`, `bridge.conversation`,
// `briefing.updated`) by relaying the Runtime's `/v1/events` stream with the fixture's events woven in.
// Enabled only by `COCKPIT_ASSISTANT_FIXTURES` on `vite` serve: it never reaches a build.
//   =1        seeded conversations and briefing
//   =empty    no conversations, nothing new in the briefing
//   =slow     reads answer after 2,5 s (loading states)
//   =nobudget the Bridge's budget is spent: no summary, every turn ends in an error
// Values combine with commas (e.g. `=1,slow`).
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

type Row = Record<string, unknown>;
const MIN = 60_000;
const H = 60 * MIN;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

type Action = {
  id: number;
  command: string;
  payload: Row;
  summary: string;
  capital: true;
  status: "pending" | "confirmed" | "dismissed" | "executed" | "failed";
  preview: { ok: boolean; reasons: string[]; detail: Row | null } | null;
  result_reasons: string[];
  decided_ts: string | null;
  decided_by: string | null;
};

type Msg = {
  id: number;
  conversation_id: number;
  author: string;
  kind: "text" | "agent_relay" | "action" | "error";
  text: string;
  ts: string;
  context: { page: string; ticker: string | null; ref: { type: string; id: string } | null } | null;
  refs: { type: string; id: string; label: string | null }[];
  action: Action | null;
};

type Conv = { id: number; title: string; created_ts: string; updated_ts: string; archived: boolean; messages: Msg[] };

type Turn = { status: "thinking" | "tool"; tool: string | null; timers: ReturnType<typeof setTimeout>[]; queued: boolean };

const ORDER_COMMANDS = new Set(["approve_order", "close_position", "modify_exit", "decide_proposal"]);
const AGENT_NAMES: Record<string, string> = {
  portfolio_manager: "the PM",
  technical_analyst: "the Technical Analyst",
  fundamental_analyst: "the Fundamental Analyst",
  sentiment_analyst: "the Sentiment Analyst",
  market_analyst: "the Market Analyst",
  risk_analyst: "the Risk Analyst",
};
const agentName = (id: string) => AGENT_NAMES[id] ?? id;
const TICKERS = ["AAPL", "NVDA", "AMD", "AVGO", "MSFT", "GOOGL", "LLY", "JPM", "TSLA", "META", "COST", "XOM", "MU"];

function seed(): { convs: Map<number, Conv>; nextMsg: number; nextAction: number } {
  let mid = 9000;
  let aid = 700;
  const convs = new Map<number, Conv>();
  const conv = (id: number, title: string, createdAgo: number, archived = false): Conv => {
    const c: Conv = { id, title, created_ts: iso(createdAgo), updated_ts: iso(createdAgo), archived, messages: [] };
    convs.set(id, c);
    return c;
  };
  const msg = (c: Conv, ago: number, author: string, text: string, extra: Partial<Msg> = {}) => {
    const m: Msg = { id: ++mid, conversation_id: c.id, author, kind: "text", text, ts: iso(ago), context: null, refs: [], action: null, ...extra };
    c.messages.push(m);
    c.updated_ts = m.ts;
    return m;
  };
  const action = (a: Omit<Action, "id" | "capital" | "result_reasons" | "decided_ts" | "decided_by"> & Partial<Action>): Action => ({
    capital: true,
    result_reasons: [],
    decided_ts: null,
    decided_by: null,
    ...a,
    id: ++aid,
  });

  const arch = conv(35, "Semiconductor watchlist", 3 * 24 * H, true);
  msg(arch, 3 * 24 * H, "luca", "Add AVGO and MU to the watchlist, I want the Technical Analyst to follow them.");
  msg(arch, 3 * 24 * H - 40_000, "bridge", "Done: AVGO and MU are in the watchlist (added by the Bridge for you). The Technical Analyst will see them at the next analysis cycle.", {
    refs: [
      { type: "ticker", id: "AVGO", label: null },
      { type: "ticker", id: "MU", label: null },
    ],
  });

  const costs = conv(38, "Sentiment costs this week", 26 * H);
  msg(costs, 26 * H, "luca", "How much did the Sentiment cost us this week? Seems like a lot.");
  msg(costs, 26 * H - 50_000, "bridge", "Seven days: $4.82 over 61 calls, 21% of agent spend. The peak is Tuesday ($1.90): two NVDA cycles redone after the news provider timeout.", {
    refs: [{ type: "agent", id: "sentiment_analyst", label: null }],
  });
  msg(costs, 25 * H, "luca", "And the breakdown per day?");
  msg(costs, 25 * H - 8000, "bridge", "Bridge daily budget exhausted ($2.00 of $2.00): I can't do more reads today. I resume tomorrow at 00:00 UTC, or sooner if you raise the Bridge budget.", { kind: "error" });

  const jpm = conv(39, "Why did the PM defer JPM", 5 * H);
  msg(jpm, 5 * H, "luca", "Why did the PM defer JPM?");
  msg(jpm, 5 * H - 60_000, "bridge", "Deferred it yesterday at 15:20. The proposal's R:R is 1.50, exactly on the Risk Gate threshold, and the Fundamental Analyst is waiting for the rate data on Thursday. The PM re-checks after that date; on the sheet the next check is set for the day after tomorrow.", {
    refs: [
      { type: "proposal", id: "407", label: "JPM proposal #407" },
      { type: "ticker", id: "JPM", label: null },
      { type: "agent", id: "portfolio_manager", label: null },
    ],
  });
  msg(jpm, 4 * H, "luca", "OK. Then approve the pending AAPL order and raise the LLY stop to 760.");
  msg(jpm, 4 * H - 30_000, "bridge", "Two actions, one per command. Order #118 is the one the PM left for manual approval.", {
    kind: "action",
    action: action({
      command: "approve_order",
      payload: { order_id: 118 },
      summary: "Buy 40 AAPL at limit 236.70, stop 224.00, target 260.80.",
      status: "executed",
      preview: { ok: true, reasons: ["All Risk Gate rules respected."], detail: { quantity: 40, price: 236.7, value: 9468, risk_amount: 508 } },
      result_reasons: ["Order sent to the broker: 40 AAPL at limit 236.70."],
      decided_ts: iso(4 * H - 20_000),
      decided_by: "luca",
    }),
    refs: [{ type: "order", id: "118", label: null }],
  });
  msg(jpm, 4 * H - 31_000, "bridge", "", {
    kind: "action",
    action: action({
      command: "modify_exit",
      payload: { ticker: "LLY", stop_price: 760, target_price: 855 },
      summary: "LLY stop from 741.00 to 760.00; target unchanged.",
      status: "dismissed",
      preview: { ok: true, reasons: [], detail: { new_risk: 312, risk_reward: 2.6 } },
      decided_ts: iso(4 * H - 10_000),
      decided_by: "luca",
    }),
  });
  msg(jpm, 3 * H, "luca", "Accept the AMD proposal.");
  msg(jpm, 3 * H - 40_000, "bridge", "I'm proposing it, but the preview already says the Risk Gate will stop it: at 4% the Technology sector would reach 34%.", {
    kind: "action",
    action: action({
      command: "decide_proposal",
      payload: { proposal_id: 401, action: "accept", reason: "Luca: accepted after the levels review." },
      summary: "Accept the long proposal on AMD (4%, R:R 1.70).",
      status: "failed",
      preview: { ok: false, reasons: ["Technology sector at 34% after entry: over the 30% limit."], detail: null },
      result_reasons: ["Risk Gate: Technology sector at 34% after entry, over the 30% limit. Proposal left pending."],
      decided_ts: iso(3 * H - 30_000),
      decided_by: "luca",
    }),
    refs: [
      { type: "proposal", id: "401", label: "Proposal AMD #401" },
      { type: "ticker", id: "AMD", label: null },
    ],
  });

  const amd = conv(40, "AMD levels with the Technical Analyst", 70 * MIN);
  msg(amd, 70 * MIN, "luca", "@technical_analyst review the AMD levels after this morning's gap", { context: { page: "terminale", ticker: "AMD", ref: { type: "ticker", id: "AMD" } } });
  msg(amd, 69 * MIN, "bridge", "I wrote to the Technical Analyst in their AMD chat, on your behalf. I'm reporting the answer here.", {
    refs: [
      { type: "agent", id: "technical_analyst", label: null },
      { type: "ticker", id: "AMD", label: null },
    ],
  });
  msg(amd, 52 * MIN, "technical_analyst", "The gap closed at 159.2: I move the support to 158.9, the candle's low. Resistance unchanged at 177.5. RSI 44, no divergence; the structure remains bullish as long as 158.9 holds.", {
    kind: "agent_relay",
    refs: [{ type: "ticker", id: "AMD", label: null }],
  });
  msg(amd, 51 * MIN, "bridge", "In summary: support drops to 158.9 and coincides with the proposal's stop, so it remains consistent. The AMD proposal is still awaiting the PM and the Risk Gate blocks it for sector exposure, not for the levels.", {
    refs: [
      { type: "proposal", id: "401", label: "Proposal AMD #401" },
      { type: "cycle", id: "11", label: null },
    ],
  });

  const aapl = conv(41, "Reduce AAPL before earnings", 9 * MIN);
  msg(aapl, 9 * MIN, "luca", "AAPL is at a loss and earnings are approaching. Does it make sense to lighten?", { context: { page: "portfolio", ticker: "AAPL", ref: { type: "position", id: "AAPL" } } });
  msg(aapl, 8 * MIN, "bridge", "Facts: 40 shares at 236.72, price 229.00, P&L −308.80 (9.2% of the portfolio). The stop is at 224.00, 2.2% from the price. The Technical Analyst sees support at 225, the Sentiment Analyst has been idle for 11 days. My view: halving halves the risk on the earnings gap without exiting the thesis, which the PM still considers valid.", {
    refs: [
      { type: "position", id: "AAPL", label: "AAPL position" },
      { type: "ticker", id: "AAPL", label: null },
    ],
  });
  msg(aapl, 6 * MIN, "bridge", "Here's the action: it only goes through if you confirm.", {
    kind: "action",
    action: action({
      command: "close_position",
      payload: { ticker: "AAPL", qty: 20, reason: "Prudent reduction before earnings" },
      summary: "Sale of 20 AAPL shares at market; 20 remain with stop 224.00.",
      status: "pending",
      preview: { ok: true, reasons: ["All Risk Gate rules respected."], detail: { quantity: 20, price: 229.0, value: 4580, realized_pnl: -154.4, remaining_qty: 20 } },
    }),
    refs: [{ type: "position", id: "AAPL", label: "AAPL position" }],
  });

  return { convs, nextMsg: mid, nextAction: aid };
}

function briefingItems(): Row[] {
  return [
    { id: "b-halt-1", type: "resume", ts: iso(12 * H), title: "Trading resumed after last night's Halt", detail: "Resumed by Luca via Telegram at 21:04.", ticker: null, ref: null, severity: "info" },
    { id: "b-agent-err-2", type: "agent_error", ts: iso(2.2 * H), title: "The Sentiment Analyst failed twice on NVDA", detail: "News provider: timeout after 10 s (retry 2/2).", ticker: "NVDA", ref: { type: "agent", id: "sentiment_analyst" }, severity: "attention" },
    { id: "b-order-118", type: "order_pending", ts: iso(4.5 * H), title: "AAPL order awaiting approval", detail: "Buy 40 AAPL at limit 236.70.", ticker: "AAPL", ref: { type: "order", id: "118" }, severity: "attention" },
    { id: "b-trade-311", type: "trade", ts: iso(6 * H), title: "Closed LLY partial for +224.28", detail: "6 shares at 812.00 (partial take profit).", ticker: "LLY", ref: { type: "trade", id: "311" }, severity: "info" },
    { id: "b-prop-401", type: "proposal_pending", ts: iso(112 * MIN), title: "AMD awaits the PM, blocked by the Risk Gate", detail: "Technology sector at 34% after entry.", ticker: "AMD", ref: { type: "proposal", id: "401" }, severity: "critical" },
    { id: "b-prop-400", type: "proposal_pending", ts: iso(38 * MIN), title: "NVDA long proposal at 4.5%, ready for the PM", detail: "Conviction 0.72, R:R 2.10.", ticker: "NVDA", ref: { type: "proposal", id: "400" }, severity: "info" },
    { id: "b-prop-407", type: "proposal_decided", ts: iso(20 * H), title: "The PM deferred JPM", detail: "R:R at the limit; review after the rate data.", ticker: "JPM", ref: { type: "proposal", id: "407" }, severity: "info" },
    { id: "b-alert-9", type: "alert", ts: iso(3 * H), title: "AAPL stop 2.2% from the price", detail: null, ticker: "AAPL", ref: { type: "position", id: "AAPL" }, severity: "attention" },
    { id: "b-dossier-msft", type: "dossier", ts: iso(2 * MIN + 30 * MIN), title: "MSFT sheet updated (v14)", detail: "The Technical Analyst and the Fundamental Analyst have rewritten their sections.", ticker: "MSFT", ref: { type: "ticker", id: "MSFT" }, severity: "info" },
    { id: "b-limits-7", type: "risk_limits", ts: iso(13 * H), title: "Risk limits v7: cash reserve at 5%", detail: "Changed by Luca: it was 8%.", ticker: null, ref: null, severity: "info" },
  ];
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("X-Dev-Fixture", "assistant");
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Row> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function assistantFixtures(runtimeUrl: string, mode: string): Plugin {
  const flags = new Set(mode.split(",").map((s) => s.trim()));
  const empty = flags.has("empty");
  const slow = flags.has("slow");
  const nobudget = flags.has("nobudget");
  const s = empty ? { convs: new Map<number, Conv>(), nextMsg: 9000, nextAction: 700 } : seed();
  const convs = s.convs;
  let nextMsg = s.nextMsg;
  let nextAction = s.nextAction;
  let nextConv = 50;
  let seenTs: string | null = empty ? new Date().toISOString() : null;
  const turns = new Map<number, Turn>();

  // --- SSE relay: the Runtime's stream with the fixture's events woven in, ids kept strictly increasing.
  const clients = new Set<ServerResponse>();
  let lastId = 0;
  let seq = 0;
  const emit = (type: string, data: unknown) => {
    seq += 1;
    const id = (lastId + seq / 1e6).toFixed(6);
    for (const c of clients) c.write(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const summary = (c: Conv) => {
    const last = c.messages.at(-1);
    return {
      id: c.id,
      title: c.title,
      created_ts: c.created_ts,
      updated_ts: c.updated_ts,
      message_count: c.messages.length,
      status: turns.has(c.id) ? "thinking" : "idle",
      archived: c.archived,
      last_message: last ? { author: last.author, text: last.text || (last.action ? last.action.summary : ""), ts: last.ts } : null,
      pending_actions: c.messages.filter((m) => m.action?.status === "pending").length,
    };
  };
  const touch = (c: Conv, m: Msg) => {
    c.messages.push(m);
    c.updated_ts = m.ts;
    emit("bridge.message", { conversation_id: c.id, message: m });
  };
  const newMsg = (c: Conv, author: string, text: string, extra: Partial<Msg> = {}): Msg => ({
    id: ++nextMsg,
    conversation_id: c.id,
    author,
    kind: "text",
    text,
    ts: new Date().toISOString(),
    context: null,
    refs: [],
    action: null,
    ...extra,
  });
  const status = (c: Conv, st: "thinking" | "tool" | "idle", tool: string | null = null) => {
    const t = turns.get(c.id);
    if (t && st !== "idle") {
      t.status = st;
      t.tool = tool;
    }
    emit("bridge.status", { conversation_id: c.id, status: st, tool });
  };
  const allActions = () => [...convs.values()].flatMap((c) => c.messages.filter((m) => m.action).map((m) => ({ ...m.action!, conversation_id: c.id })));
  const findAction = (id: number) => {
    for (const c of convs.values()) for (const m of c.messages) if (m.action?.id === id) return { c, a: m.action };
    return null;
  };

  /** A scripted Bridge turn: thinking → a tool → thinking → reply (and an action, a relay or an error by keyword). */
  const runTurn = (c: Conv, text: string, ctx: Msg["context"]) => {
    const t: Turn = { status: "thinking", tool: null, timers: [], queued: false };
    turns.set(c.id, t);
    const at = (ms: number, fn: () => void) => t.timers.push(setTimeout(fn, ms));
    const lower = text.toLowerCase();
    const mention = /(?:^|\s)@([a-z_]+)/.exec(lower)?.[1] ?? null;
    const ticker = TICKERS.find((x) => new RegExp(`\\b${x}\\b`, "i").test(text)) ?? ctx?.ticker ?? null;
    const end = () => {
      turns.delete(c.id);
      status(c, "idle");
      emit("bridge.conversation", { conversation: summary(c) });
      if (t.queued) runTurn(c, "(message arrived during the turn)", null);
    };

    at(250, () => status(c, "thinking"));
    if (nobudget || /budget/.test(lower)) {
      at(1100, () => {
        touch(c, newMsg(c, "bridge", "Bridge daily budget exhausted ($2.00 of $2.00): I can't read or reply until tomorrow at 00:00 UTC, or until you raise the Bridge budget.", { kind: "error" }));
        end();
      });
      return;
    }
    at(900, () => status(c, "tool", mention ? "message_agent" : ticker ? "read_dossier" : "get_portfolio"));
    at(2200, () => status(c, "tool", ticker ? "get_positions" : "read_events"));
    at(3300, () => status(c, "thinking"));
    at(4300, () => {
      if (mention) {
        touch(c, newMsg(c, "bridge", `I wrote to ${agentName(mention)} in their${ticker ? ` ${ticker}` : ""} chat, on your behalf. I'm reporting the answer here.`, { refs: [{ type: "agent", id: mention, label: null }] }));
        end();
        setTimeout(() => {
          touch(c, newMsg(c, mention, `Received. ${ticker ? `On ${ticker} ` : ""}I re-read the data and update my section of the sheet by the next cycle; for now I see no reason to change the reading.`, { kind: "agent_relay", refs: ticker ? [{ type: "ticker", id: ticker, label: null }] : [] }));
          runTurnSummary(c, mention);
        }, 5000);
        return;
      }
      if (/clos|reduc|sell|lighten/.test(lower)) {
        const tk = ticker ?? "AAPL";
        const blocked = tk === "AMD";
        touch(c, newMsg(c, "bridge", `I'm proposing the action below: it won't go through until you confirm, and the Runtime rechecks everything at execution time.`, {
          kind: "action",
          refs: [{ type: "position", id: tk, label: `Position ${tk}` }],
          action: {
            id: ++nextAction,
            command: "close_position",
            payload: { ticker: tk, qty: /half/.test(lower) ? 20 : null, reason: "Request from Luca via Bridge" },
            summary: /half/.test(lower) ? `Sell half of the ${tk} position at market.` : `Close the entire ${tk} position at market.`,
            capital: true,
            status: "pending",
            preview: blocked
              ? { ok: false, reasons: ["No open position on AMD: nothing to close."], detail: null }
              : { ok: true, reasons: ["All Risk Gate rules respected."], detail: { quantity: 20, price: 229.0, value: 4580, realized_pnl: -154.4 } },
            result_reasons: [],
            decided_ts: null,
            decided_by: null,
          },
        }));
        emit("bridge.action", { conversation_id: c.id, action: c.messages.at(-1)!.action });
        end();
        return;
      }
      touch(c, newMsg(c, "bridge", ticker
        ? `On ${ticker}: the sheet is at version 14, updated 28 minutes ago by the ticker agent. Long thesis with conviction 0.72; the Technical Analyst sees support at 171.6 and Risk confirms the stop within 1% of capital. No open orders. Want me to ask the Technical Analyst to review the levels?`
        : "Since your last visit: portfolio +0.4%, no new trades, two proposals awaiting the PM (NVDA ready, AMD blocked by the Risk Gate for sector exposure). The only thing that needs you is the AAPL order for manual approval.", {
        refs: ticker ? [{ type: "ticker", id: ticker, label: null }] : [{ type: "proposal", id: "400", label: "NVDA proposal #400" }, { type: "order", id: "118", label: null }],
      }));
      if (c.title.startsWith("New") || c.messages.length <= 2) {
        c.title = ticker ? `Questions on ${ticker}` : "What happened today";
      }
      end();
    });
  };

  const runTurnSummary = (c: Conv, agent: string) => {
    const t: Turn = { status: "thinking", tool: null, timers: [], queued: false };
    turns.set(c.id, t);
    status(c, "thinking");
    t.timers.push(
      setTimeout(() => {
        touch(c, newMsg(c, "bridge", `In short: ${agentName(agent)} does not change their reading for now and will update the sheet by the next cycle. I'll let you know here if anything changes.`));
        turns.delete(c.id);
        status(c, "idle");
      }, 1800),
    );
  };

  const briefing = () => {
    const since = seenTs ?? iso(14 * H);
    const items = empty ? [] : briefingItems().filter((i) => Date.parse(String(i.ts)) > Date.parse(since));
    const count = (t: string) => items.filter((i) => i.type === t).length;
    return {
      since,
      generated_ts: new Date().toISOString(),
      summary_text: nobudget || !items.length ? null : "Quiet night on the portfolio (+0.4%). Two proposals await the PM: NVDA is ready, AMD is blocked by the Risk Gate for sector exposure. The Sentiment Analyst failed twice on the news provider, and the AAPL order awaits your approval.",
      summary_ts: nobudget || !items.length ? null : iso(12 * MIN),
      portfolio: { value: 101284.12, change: 402.9, change_fraction: 0.004 },
      counts: {
        trades: count("trade"),
        orders_pending: count("order_pending"),
        proposals_pending: count("proposal_pending"),
        proposals_decided: count("proposal_decided"),
        alerts: count("alert"),
        agent_errors: count("agent_error"),
      },
      items: items.sort((a, b) => Date.parse(String(b.ts)) - Date.parse(String(a.ts))),
    };
  };

  const halted = async () => {
    try {
      const h = (await (await fetch(`${runtimeUrl}/v1/health`)).json()) as Row;
      return h.halted === true;
    } catch {
      return false;
    }
  };

  return {
    name: "cockpit-assistant-fixtures",
    apply: "serve",
    configureServer(server) {
      server.config.logger.info(`  ⚠ Assistant: development fixtures active for the Bridge (COCKPIT_ASSISTANT_FIXTURES=${mode})`);
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://dev");
        const p = url.pathname;
        const q = (k: string) => url.searchParams.get(k);

        if (req.method === "GET" && p === "/v1/events") {
          const raw = q("after") ?? (req.headers["last-event-id"] as string | undefined) ?? "";
          const after = raw === "" ? NaN : Math.floor(Number(raw));
          if (Number.isFinite(after) && after > lastId) {
            lastId = after;
            seq = 0;
          }
          const up = new URL("/v1/events", runtimeUrl);
          if (Number.isFinite(after)) up.searchParams.set("after", String(after));
          const upReq = http.get(up, (upRes) => {
            if ((upRes.statusCode ?? 500) >= 400) {
              res.statusCode = upRes.statusCode ?? 502;
              upRes.pipe(res);
              return;
            }
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
            res.flushHeaders();
            clients.add(res);
            let buf = "";
            upRes.setEncoding("utf8");
            upRes.on("data", (chunk: string) => {
              buf += chunk;
              let i: number;
              // Forward whole events only, so a woven-in event never lands inside one.
              while ((i = buf.indexOf("\n\n")) >= 0) {
                const evt = buf.slice(0, i + 2);
                buf = buf.slice(i + 2);
                const m = /^id:\s*(\d+)/m.exec(evt);
                if (m && Number(m[1]) > lastId) {
                  lastId = Number(m[1]);
                  seq = 0;
                }
                res.write(evt);
              }
            });
            upRes.on("end", () => {
              clients.delete(res);
              res.end();
            });
          });
          upReq.on("error", () => {
            clients.delete(res);
            if (!res.headersSent) send(res, 502, { detail: "Runtime unreachable" });
            else res.end();
          });
          req.on("close", () => {
            clients.delete(res);
            upReq.destroy();
          });
          return;
        }

        const isRead = req.method === "GET" && /^\/v1\/read\/(bridge_conversations|bridge_conversation|bridge_actions|briefing)$/.test(p);
        if (isRead && slow) await sleep(2500);

        if (req.method === "GET" && p === "/v1/read/bridge_conversations") {
          const archived = q("archived") === "true";
          const term = (q("q") ?? "").toLowerCase();
          const rows = [...convs.values()]
            .filter((c) => c.archived === archived)
            .filter((c) => !term || c.title.toLowerCase().includes(term) || c.messages.some((m) => m.text.toLowerCase().includes(term)))
            .sort((a, b) => Date.parse(b.updated_ts) - Date.parse(a.updated_ts))
            .slice(0, Number(q("limit") ?? 100))
            .map(summary);
          return send(res, 200, rows);
        }
        if (req.method === "GET" && p === "/v1/read/bridge_conversation") {
          const c = convs.get(Number(q("id")));
          if (!c) return send(res, 404, { detail: `Conversation ${q("id")} does not exist` });
          const limit = Number(q("limit") ?? 100);
          return send(res, 200, { id: c.id, title: c.title, created_ts: c.created_ts, updated_ts: c.updated_ts, status: turns.has(c.id) ? "thinking" : "idle", archived: c.archived, messages: c.messages.slice(-limit) });
        }
        if (req.method === "GET" && p === "/v1/read/bridge_actions") {
          return send(res, 200, allActions().filter((a) => !q("status") || a.status === q("status")));
        }
        if (req.method === "GET" && p === "/v1/read/briefing") return send(res, 200, briefing());

        if (req.method === "POST" && p.startsWith("/v1/commands/")) {
          const name = p.slice("/v1/commands/".length);
          if (!["bridge_say", "bridge_stop", "bridge_rename_conversation", "bridge_archive_conversation", "bridge_action_decide", "mark_briefing_seen"].includes(name)) return next();
          const body = await readBody(req);
          const refuse = (...reasons: string[]) => send(res, 200, { ok: false, data: {}, reasons });

          if (name === "bridge_say") {
            const text = String(body.text ?? "").trim();
            if (!text) return refuse("The message is empty");
            let c = body.conversation_id === null || body.conversation_id === undefined ? null : convs.get(Number(body.conversation_id));
            if (body.conversation_id !== null && body.conversation_id !== undefined && !c) return refuse(`Conversation ${body.conversation_id} does not exist`);
            if (!c) {
              const id = ++nextConv;
              c = { id, title: text.split(/\s+/).slice(0, 6).join(" "), created_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), archived: false, messages: [] };
              convs.set(id, c);
              emit("bridge.conversation", { conversation: summary(c) });
            }
            const ctx = (body.context ?? null) as Msg["context"];
            const m = newMsg(c, "luca", text, { context: ctx });
            touch(c, m);
            const running = turns.get(c.id);
            if (running) running.queued = true;
            else runTurn(c, text, ctx);
            return send(res, 200, { ok: true, data: { conversation_id: c.id, message_id: m.id }, reasons: [] });
          }
          if (name === "bridge_stop") {
            const c = convs.get(Number(body.conversation_id));
            if (!c) return refuse(`Conversation ${body.conversation_id} does not exist`);
            const t = turns.get(c.id);
            if (!t) return refuse("No turn in progress in this conversation");
            t.timers.forEach(clearTimeout);
            turns.delete(c.id);
            touch(c, newMsg(c, "bridge", "I'll stop here, as you asked. I'll resume from your next message."));
            status(c, "idle");
            return send(res, 200, { ok: true, data: { conversation_id: c.id }, reasons: [] });
          }
          if (name === "bridge_rename_conversation") {
            const c = convs.get(Number(body.conversation_id));
            const title = String(body.title ?? "").trim();
            if (!c) return refuse(`Conversation ${body.conversation_id} does not exist`);
            if (!title) return refuse("The title is empty");
            c.title = title.slice(0, 120);
            emit("bridge.conversation", { conversation: summary(c) });
            return send(res, 200, { ok: true, data: { conversation_id: c.id }, reasons: [] });
          }
          if (name === "bridge_archive_conversation") {
            const c = convs.get(Number(body.conversation_id));
            if (!c) return refuse(`Conversation ${body.conversation_id} does not exist`);
            c.archived = body.archived === true;
            emit("bridge.conversation", { conversation: summary(c) });
            return send(res, 200, { ok: true, data: { conversation_id: c.id }, reasons: [] });
          }
          if (name === "mark_briefing_seen") {
            seenTs = String(body.ts ?? new Date().toISOString());
            emit("briefing.updated", { since: seenTs });
            return send(res, 200, { ok: true, data: { since: seenTs }, reasons: [] });
          }
          if (name === "bridge_action_decide") {
            const hit = findAction(Number(body.action_id));
            if (!hit) return refuse(`Action #${body.action_id} does not exist`);
            const { c, a } = hit;
            if (body.decision !== "confirm" && body.decision !== "dismiss") return refuse(`Invalid decision: ${body.decision}`);
            if (body.decision === "confirm" && body.confirm !== true) return refuse("To execute a capital action confirm: true is required");
            if (a.status !== "pending") return refuse(`The action is already ${a.status}`);
            const now = new Date().toISOString();
            if (body.decision === "dismiss") {
              Object.assign(a, { status: "dismissed", decided_ts: now, decided_by: "luca" });
              emit("bridge.action", { conversation_id: c.id, action: a });
              touch(c, newMsg(c, "bridge", "Cancelled: I did not execute anything."));
              return send(res, 200, { ok: true, data: { action_id: a.id, status: a.status }, reasons: [] });
            }
            Object.assign(a, { status: "confirmed", decided_ts: now, decided_by: "luca" });
            emit("bridge.action", { conversation_id: c.id, action: a });
            const isHalted = ORDER_COMMANDS.has(a.command) && (await halted());
            setTimeout(() => {
              if (isHalted) Object.assign(a, { status: "failed", result_reasons: ["Halt active: no order is sent to the broker. Resume trading and ask me again."] });
              else if (a.preview && !a.preview.ok) Object.assign(a, { status: "failed", result_reasons: a.preview.reasons.map((r) => `Risk Gate: ${r}`) });
              else
                Object.assign(a, {
                  status: "executed",
                  result_reasons: [a.command === "close_position" ? `Sell order sent to the broker: ${a.payload.qty ?? "all the"} shares ${a.payload.ticker} at market.` : "Command executed by the Runtime."],
                });
              emit("bridge.action", { conversation_id: c.id, action: a });
              touch(c, newMsg(c, "bridge", a.status === "executed" ? "Executed. The portfolio updates as soon as the broker confirms the fill." : `Did not start: ${a.result_reasons.join(" ")}`));
            }, 1200);
            return send(res, 200, { ok: true, data: { action_id: a.id, status: "confirmed" }, reasons: [] });
          }
        }
        next();
      });
    },
  };
}
