/** The order draft of a ticker, recomputed from its shared state, the market and the account. */
import { averageTrueRange } from "../analysis/indicators.ts";
import type { Account, Position } from "../brokers/types.ts";
import { Decimal, dec } from "../decimal.ts";
import {
  buildOrderDraft, DEFAULT_K_STOP, DEFAULT_K_TP, defaultKEntry, draftHash,
} from "../execution/order-draft.ts";
import type { Side } from "../execution/order-draft.ts";
import { errorText, logger } from "../log.ts";
import { tickerState } from "./context.ts";
import type { TickerState, ToolContext } from "./context.ts";
import type { Bar, Quote } from "./market-data.ts";

const log = logger("tools.drafting");

/** A value already read, or the error of its read: the error is thrown only if the value is needed. */
type Read<Value> = () => Value;

/** Everything a draft needs from outside the database. */
export type DraftMarket = {
  quote: Read<Quote>;
  bars: Read<Bar[]>;
  account: Read<Account>;
  positions: Read<Position[]>;
};

/** Runs the work now and returns a function that later gives its value or throws its error. */
async function read<Value>(work: () => Promise<Value>): Promise<Read<Value>> {
  try {
    const value = await work();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/**
 * Reads the price, daily bars, account and positions before the state is touched: the draft is then
 * computed and saved without waiting, so no other agent can change the state in between.
 */
export async function readDraftMarket(context: ToolContext, ticker: string): Promise<DraftMarket> {
  const symbol = ticker.toUpperCase().trim();
  const [quote, bars, account, positions] = await Promise.all([
    read(() => context.marketData.quote(symbol)),
    read(() => context.marketData.ohlcv(symbol, "1d", 30)),
    read(() => context.broker.getAccount()),
    read(() => context.broker.getPositions()),
  ]);
  return { quote, bars, account, positions };
}

/** What the draft is for; `quantity` is the part of the position to sell, null for all of it. */
type Intent = { side: Side; conviction: Decimal; quantity: number | null };

/** The side the Portfolio Manager asks to see, or has decided. */
export type AskedSide = { side: Side; quantity: number | null };

const DEFAULT_CONVICTION = dec("0.5");

/** True for "buy" or "sell". */
const isSide = (value: unknown): value is Side => value === "buy" || value === "sell";

/** A conviction as an exact number; a missing or unreadable one counts as the default. */
function readConviction(symbol: string, value: unknown): Decimal {
  if (value === undefined) return DEFAULT_CONVICTION;
  try {
    return dec(value as number);
  } catch (error) {
    log.warning(`Conviction on ${symbol} unreadable`, error);
    return DEFAULT_CONVICTION;
  }
}

/** What the last proposal says, else the first analyst who says buy or sell. */
function proposedIntent(context: ToolContext, symbol: string, state: TickerState): Intent | null {
  const proposal = context.db.get<{ id: number; direction: string; conviction: number }>(
    "SELECT id, direction, conviction FROM proposals WHERE ticker = ? ORDER BY id DESC LIMIT 1", symbol,
  );
  if (proposal && isSide(proposal.direction)) {
    const part = state.partial_sell;
    return {
      side: proposal.direction,
      conviction: readConviction(symbol, proposal.conviction),
      quantity: part?.proposal_id === proposal.id ? part.quantity : null,
    };
  }
  const suggestion = Object.values<any>(state.suggestions ?? {}).find((one) => isSide(one?.direction));
  if (!suggestion) return null;
  return { side: suggestion.direction, conviction: readConviction(symbol, suggestion.conviction), quantity: null };
}

/** The intent of the draft: the side asked for, else the one decided, else the one proposed. */
function intent(context: ToolContext, symbol: string, state: TickerState, asked?: AskedSide): Intent | null {
  const proposed = proposedIntent(context, symbol, state);
  const { decision } = state;
  const decided = isSide(decision?.action) ? { side: decision.action, quantity: decision.quantity ?? null } : null;
  const wanted = asked ?? decided;
  if (!wanted) return proposed;
  // The same conviction before and after the decision, so that entry and size are those already read (#179).
  const conviction = proposed && proposed.side === wanted.side ? proposed.conviction : DEFAULT_CONVICTION;
  return { ...wanted, conviction };
}

/** The ATR of the daily bars, or `null` with fewer than 15 of them. */
function dailyAtr(bars: Bar[]): Decimal | null {
  if (bars.length < 15) return null;
  /** One price of every bar (high, low or close) as exact decimals. */
  const column = (key: "h" | "l" | "c") => bars.map((bar) => dec(bar[key]));
  return averageTrueRange(column("h"), column("l"), column("c"), 14).at(-1) ?? null;
}

/** Room left under the Risk Gate's max position; `null` when there is no limit. */
function maxBuyNotional(context: ToolContext, symbol: string, equity: Decimal, market: DraftMarket): Decimal | null {
  const fraction = context.maxPositionFraction?.() ?? null;
  if (fraction === null) return null;
  const held = market.positions()
    .filter((position) => position.symbol.toUpperCase() === symbol)
    .reduce((total, position) => total.plus(dec(position.market_value).abs()), dec(0));
  return Decimal.max(0, equity.times(dec(fraction)).minus(held));
}

/** A number as Python writes a float ("50.0"): the text of a sold quantity is part of the draft hash. */
function floatText(value: number): string {
  const text = dec(value).toFixed();
  return text.includes(".") ? text : `${text}.0`;
}

/**
 * Sets `state.draft` when direction, price, ATR, equity (and, to sell, shares) exist; else leaves it.
 * Throws when something it needs cannot be read.
 */
export function recomputeDraft(
  context: ToolContext, ticker: string, state: TickerState, market: DraftMarket, asked?: AskedSide,
): void {
  const symbol = ticker.toUpperCase().trim();
  const wanted = intent(context, symbol, state, asked);
  if (!wanted) return;
  const { side, conviction, quantity } = wanted;

  const price = dec(market.quote().price);
  if (price.lte(0)) return;
  const atr = dailyAtr(market.bars());
  if (!atr || atr.lte(0)) return;
  const equity = dec(market.account().equity);
  if (equity.lte(0)) return;

  let positionQuantity: string | null = null;
  if (side === "sell") {
    const held = market.positions().find((position) => position.symbol.toUpperCase() === symbol);
    if (!held || held.qty <= 0) return;
    positionQuantity = floatText(quantity === null ? held.qty : Math.min(quantity, held.qty));
  }

  const chosen = state.coefficients ?? {};
  const inputs = {
    symbol,
    side,
    currentPrice: price,
    atr,
    equity,
    riskFraction: dec(chosen.risk_fraction ?? "0.01"),
    kEntry: chosen.k_entry == null ? defaultKEntry(conviction) : dec(chosen.k_entry),
    kStop: dec(chosen.k_stop ?? DEFAULT_K_STOP),
    kTp: dec(chosen.k_tp ?? DEFAULT_K_TP),
    positionQuantity,
    maxNotional: side === "buy" ? maxBuyNotional(context, symbol, equity, market) : null,
  };
  try {
    const draft = buildOrderDraft(inputs);
    /** The value as a normal number, or null. */
    const number = (value: Decimal | null) => value?.toNumber() ?? null;
    state.draft = {
      symbol: draft.symbol,
      side: draft.side,
      entry: draft.entry.toNumber(),
      stop: number(draft.stop),
      take_profit: number(draft.takeProfit),
      quantity: draft.quantity.toNumber(),
      risk_reward: number(draft.riskReward),
      risk_amount: number(draft.riskAmount),
      notional: draft.notional.toNumber(),
      atr: number(draft.atr),
      draft_hash: draftHash(draft),
      // The numbers above lose the text the hash is computed on: `orderDraft(text)` rebuilds the same draft.
      text: draft.text,
    };
  } catch (error) {
    log.warning(`No order draft for ${symbol}`, error); // for example a size of zero shares
  }
}

/** `recomputeDraft` for a tool that must still save its work: the failure goes back to the agent. */
export function tryRecomputeDraft(
  context: ToolContext, ticker: string, state: TickerState, market: DraftMarket,
): { draft_error?: string } {
  try {
    recomputeDraft(context, ticker, state, market);
    return {};
  } catch (error) {
    log.warning(`Order draft of ${ticker} not computable`, error);
    return { draft_error: errorText(error) };
  }
}

/**
 * The order draft of a ticker as it is now; throws when the price or the account cannot be read.
 * `asked` gives the side when nobody proposed one.
 */
export async function currentDraft(
  context: ToolContext, ticker: string, asked?: AskedSide,
): Promise<{ ticker: string; draft: any }> {
  const market = await readDraftMarket(context, ticker);
  const state = tickerState(context.db, ticker);
  if (asked) delete state.draft; // an old draft may be of the other side
  recomputeDraft(context, ticker, state, market, asked);
  return { ticker, draft: state.draft ?? null };
}

/**
 * The entry a proposed buy would have now, which a price alert watches; `null` with `draft_error`
 * when the market cannot be read, `null` alone for a sell or when no draft is possible.
 */
export async function deferredBuyEntry(
  context: ToolContext, proposalId: number,
): Promise<{ entry: number | null; draft_error?: string }> {
  const row = context.db.get<{ ticker: string; direction: string }>(
    "SELECT ticker, direction FROM proposals WHERE id = ?", proposalId,
  );
  if (row?.direction !== "buy") return { entry: null };
  const market = await readDraftMarket(context, row.ticker);
  const state = tickerState(context.db, row.ticker);
  delete state.draft; // an old draft has an old price
  const failure = tryRecomputeDraft(context, row.ticker, state, market);
  return { entry: state.draft?.side === "buy" ? state.draft.entry : null, ...failure };
}
