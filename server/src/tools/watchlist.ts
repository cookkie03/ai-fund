/** Changes of the watchlist, shared with the cockpit commands, and the watchlist tools of the agents. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { addWatchlist, listWatchlist, removeWatchlist } from "../storage/office/tickers.ts";
import type { OfficeDb } from "../storage/office-db.ts";
import { nowIso } from "./context.ts";
import type { Caller, ToolContext } from "./context.ts";
import { defineTool } from "./tool.ts";

/** The ticker in upper case; throws when empty. */
function cleanTicker(ticker: string): string {
  const symbol = ticker.trim().toUpperCase();
  if (!symbol) throw new Error("Ticker is required");
  return symbol;
}

/** Adds one ticker with a required reason and publishes `watchlist.added`; returns the symbol. */
export function addToWatchlist(db: OfficeDb, entry: {
  ticker: string;
  reason: string;
  actor: string;
  addedTs?: string;
}): string {
  const symbol = cleanTicker(entry.ticker);
  const reason = entry.reason.trim();
  if (!reason) throw new Error("Reason is required when adding to the watchlist");
  db.transaction(() => {
    addWatchlist(db, { ticker: symbol, note: reason, addedTs: entry.addedTs, addedBy: entry.actor });
    db.eventLog?.append({
      type: "watchlist.added",
      subject: `ticker:${symbol}`,
      payload: { action: "add", ticker: symbol, reason, note: reason },
      actor: entry.actor,
    });
  });
  return symbol;
}

/** Removes one ticker, refusing a held one, and publishes `watchlist.removed`; false if it was not there. */
export function removeFromWatchlist(db: OfficeDb, entry: { ticker: string; reason: string; actor: string }): boolean {
  const symbol = cleanTicker(entry.ticker);
  const reason = entry.reason.trim();
  return db.transaction(() => {
    if (db.get("SELECT 1 FROM trades WHERE UPPER(ticker) = ? AND closed_ts IS NULL LIMIT 1", symbol)) {
      throw new Error(`Cannot remove ${symbol}: an open position is held`);
    }
    const removed = removeWatchlist(db, symbol);
    if (removed) {
      db.eventLog?.append({
        type: "watchlist.removed",
        subject: `ticker:${symbol}`,
        payload: { action: "remove", ticker: symbol, reason, note: reason },
        actor: entry.actor,
      });
    }
    return removed;
  });
}

const tickerArgs = {
  ticker: z.string().nullable().default(null).describe("Single ticker symbol"),
  tickers: z.array(z.string()).nullable().default(null).describe("List of ticker symbols"),
};

/** `ticker` and `tickers` as one list, upper case, without blanks and duplicates. */
function symbolsOf(args: { ticker: string | null; tickers: string[] | null }): string[] {
  const all = [args.ticker ?? "", ...(args.tickers ?? [])].map((ticker) => ticker.toUpperCase().trim());
  return [...new Set(all.filter(Boolean))];
}

/** The watchlist tools of every agent except subagents. */
export function watchlistTools(context: ToolContext, { agentName }: Caller): ToolSpec[] {
  const { db } = context;
  /** Adds one ticker to the watchlist. */
  const add = (ticker: string, reason: string) =>
    addToWatchlist(db, { ticker, reason, actor: agentName, addedTs: nowIso(context) });
  /** Removes one ticker from the watchlist. */
  const remove = (ticker: string, reason: string) => removeFromWatchlist(db, { ticker, reason, actor: agentName });

  /** Applies one change to every symbol, all or none, and returns the new list. */
  function change(symbols: string[], reason: string, apply: typeof add | typeof remove, verb: string) {
    if (symbols.length === 0) throw new Error("At least one ticker is required");
    if (!reason.trim()) throw new Error(`Reason is required when ${verb} the watchlist`);
    db.transaction(() => {
      for (const symbol of symbols) apply(symbol, reason);
    });
    return listWatchlist(db);
  }

  return [
    defineTool({
      name: "watchlist_get",
      description: "Read current watchlist tickers with who added them and why.",
      input: z.object({}),
      execute: () => listWatchlist(db),
    }),
    defineTool({
      name: "watchlist_add",
      description:
        "Add one or more tickers to the watchlist with a required reason. " +
        "The reason is shown in the UI and event log.",
      input: z.object({
        ...tickerArgs,
        reason: z.string().min(1).describe("Why the ticker deserves attention (shown in the UI)"),
      }),
      execute: (args) => change(symbolsOf(args), args.reason, add, "adding to"),
    }),
    defineTool({
      name: "watchlist_remove",
      description:
        "Remove one or more tickers from the watchlist with a required reason. " +
        "Refuses to remove tickers with open positions.",
      input: z.object({
        ...tickerArgs,
        reason: z.string().min(1).describe("Why the ticker no longer deserves attention"),
      }),
      execute: (args) => change(symbolsOf(args), args.reason, remove, "removing from"),
    }),
    defineTool({
      name: "watchlist_set",
      description:
        "Backward-compatible watchlist action tool. Prefer watchlist_add or " +
        "watchlist_remove; action='set' replaces the whole watchlist.",
      input: z.object({
        action: z.enum(["add", "remove", "set"]).default("add")
          .describe("Action: 'add' ticker, 'remove' ticker, or 'set' whole watchlist"),
        ...tickerArgs,
        note: z.string().default("").describe("Optional note for the ticker(s)"),
      }),
      execute: (args) => {
        const symbols = symbolsOf(args);
        const note = args.note.trim();
        if (args.action === "add") return change(symbols, note || "Added to the watchlist", add, "adding to");
        if (args.action === "remove") {
          return change(symbols, note || "Removed from the watchlist", remove, "removing from");
        }
        const reason = note || "Watchlist set";
        db.transaction(() => {
          const current = listWatchlist(db).map((row) => row.ticker);
          for (const symbol of current.filter((ticker) => !symbols.includes(ticker))) remove(symbol, reason);
          for (const symbol of [...symbols].sort()) add(symbol, reason);
        });
        return listWatchlist(db);
      },
    }),
  ];
}
