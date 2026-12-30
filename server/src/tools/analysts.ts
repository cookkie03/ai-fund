/** The tools of every specialist analyst: its analysis, its suggestion and the coefficients of its competence. */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { setTickerState, writeDossierSection } from "../storage/office/tickers.ts";
import { nowIso, tickerState } from "./context.ts";
import type { Caller, TickerState, ToolContext } from "./context.ts";
import { readDraftMarket, tryRecomputeDraft } from "./drafting.ts";
import { defineTool } from "./tool.ts";

const ticker = z.string().describe("Ticker symbol");
/** A tool parameter that is a number or null, with its description. */
const coefficient = (text: string) => z.number().nullable().default(null).describe(text);

/** Which coefficients each role may set, and the text of the refusal. */
const COMPETENCE: Record<string, { keys: string[]; only: string; needed: string }> = {
  risk_analyst: {
    keys: ["k_entry", "risk_fraction"],
    only: "risk_analyst may only set k_entry and risk_fraction",
    needed: "Must provide k_entry or risk_fraction",
  },
  technical_analyst: {
    keys: ["k_stop", "k_tp", "k_trail_act", "k_trail"],
    only: "technical_analyst may only set k_stop, k_tp, k_trail_act, k_trail",
    needed: "Must provide at least one technical coefficient",
  },
};

/** Highest value of each coefficient; all must be above 0, except `k_entry` which may be 0. */
const MAXIMUM: Record<string, number> = { k_entry: 10, risk_fraction: 1, k_stop: 20, k_tp: 50, k_trail_act: 20, k_trail: 20 };

/** The given coefficients, after checking that the role may set them and that they are in bounds. */
function checkedCoefficients({ agentName, role }: Caller, values: Record<string, number | null>) {
  const competence = COMPETENCE[role];
  if (!competence) throw new Error(`Agent ${agentName} (${role}) is not authorized to set coefficients`);
  const given = Object.entries(values).filter((entry): entry is [string, number] => entry[1] !== null);
  if (given.some(([key]) => !competence.keys.includes(key))) throw new Error(competence.only);
  if (given.length === 0) throw new Error(competence.needed);
  for (const [key, value] of given) {
    const maximum = MAXIMUM[key]!;
    const tooLow = key === "k_entry" ? value < 0 : value <= 0;
    if (tooLow || value > maximum) {
      const range = `${key === "k_entry" ? "[" : "("}0.0, ${maximum}.0]`;
      throw new Error(`${key} out of bounds ${range}: ${value}`);
    }
  }
  return Object.fromEntries(given);
}

/** The analysis, suggestion and coefficient tools of an analyst. */
export function analystTools(context: ToolContext, caller: Caller): ToolSpec[] {
  const { db } = context;
  const { agentName, role } = caller;

  /** Changes the state of a ticker, recomputes its draft and saves it, with no wait in between. */
  async function updateState(symbol: string, change: (state: TickerState) => void, alsoWrite?: () => void) {
    const market = await readDraftMarket(context, symbol);
    return db.transaction(() => {
      const state = tickerState(db, symbol);
      change(state);
      const failure = tryRecomputeDraft(context, symbol, state, market);
      setTickerState(db, { ticker: symbol, state, updatedTs: nowIso(context) });
      alsoWrite?.();
      return { state, failure };
    });
  }

  return [
    defineTool({
      name: "write_analysis",
      description: "Update your specialist analysis section in the ticker state.",
      input: z.object({ ticker, section_text: z.string().describe("Analysis text from this specialist analyst") }),
      execute: async (args) => {
        const symbol = args.ticker.toUpperCase().trim();
        const text = args.section_text;
        const { failure } = await updateState(
          symbol,
          (state) => {
            (state.analyses ??= {})[agentName] = text;
          },
          () => {
            const ts = nowIso(context);
            const value = {
              agent: agentName, section: role, text, ts, reference_date: ts.slice(0, 10),
              confidence: null, status: "active",
            };
            writeDossierSection(db, { ticker: symbol, section: "desks", value, author: agentName, ts });
          },
        );
        return { status: "ok", ticker: symbol, agent: agentName, ...failure };
      },
    }),
    defineTool({
      name: "suggest",
      description: "Suggest trading direction (buy/sell/hold) and conviction (0..1).",
      input: z.object({
        ticker,
        direction: z.enum(["buy", "sell", "hold"]).describe("Suggested trading direction: buy, sell, or hold"),
        conviction: z.number().min(0).max(1).describe("Conviction level between 0.0 (weakest) and 1.0 (strongest)"),
      }),
      execute: async ({ direction, conviction, ...args }) => {
        const symbol = args.ticker.toUpperCase().trim();
        const { failure } = await updateState(symbol, (state) => {
          (state.suggestions ??= {})[agentName] = { direction, conviction };
        });
        return { status: "ok", ticker: symbol, agent: agentName, direction, conviction, ...failure };
      },
    }),
    defineTool({
      name: "set_coefficients",
      description:
        "Set order calculation coefficients strictly by competence and bounds " +
        "(Risk Analyst: k_entry, risk_fraction; Technical Analyst: k_stop, k_tp, k_trail_act, k_trail).",
      input: z.object({
        ticker,
        k_entry: coefficient("ATR entry offset multiplier (Risk Analyst only, >= 0.0)"),
        risk_fraction: coefficient("Fraction of equity risked on trade (Risk Analyst only, in (0, 1])"),
        k_stop: coefficient("ATR stop loss multiplier (Technical Analyst only, > 0.0)"),
        k_tp: coefficient("ATR take profit multiplier (Technical Analyst only, > 0.0)"),
        k_trail_act: coefficient("ATR trailing activation offset (Technical Analyst only, > 0.0)"),
        k_trail: coefficient("ATR trailing distance multiplier (Technical Analyst only, > 0.0)"),
      }),
      execute: async ({ ticker: name, ...values }) => {
        const symbol = name.toUpperCase().trim();
        const coefficients = checkedCoefficients(caller, values);
        const { state, failure } = await updateState(symbol, (current) => {
          Object.assign((current.coefficients ??= {}), coefficients);
        });
        return { status: "ok", ticker: symbol, coefficients: state.coefficients, ...failure };
      },
    }),
  ];
}
