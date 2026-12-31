/** What a reply of the Bridge mentions (tickers, orders, agents), and the title of a new conversation. */

export type Ref = { type: "ticker" | "order" | "trade" | "proposal" | "agent"; id: string | number; label: string };

/** Upper-case words that are not tickers. */
const NOT_TICKERS = new Set([
  "OK", "PM", "ATR", "SMA", "EMA", "RSI", "MACD", "USD", "EUR", "SL", "TP", "LLM", "SSE", "UI", "DB",
]);

const AGENT_LABELS = {
  portfolio_manager: "Portfolio Manager",
  technical_analyst: "Technical Analyst",
  fundamental_analyst: "Fundamental Analyst",
  market_analyst: "Market Analyst",
  sentiment_analyst: "Sentiment Analyst",
  risk_analyst: "Risk Analyst",
};

const NUMBERED = [
  { type: "order", label: "Order", pattern: /order\s*(?:#|n\.\s*|id\s*)?(\d+)/gi },
  { type: "trade", label: "Trade", pattern: /trade\s*(?:#|n\.\s*|id\s*)?(\d+)/gi },
  { type: "proposal", label: "Proposal", pattern: /proposal\s*(?:#|n\.\s*|id\s*)?(\d+)/gi },
] as const;

/** The entities a text mentions, each once. Example: "NVDA, order #12" gives a ticker and an order. */
export function extractRefs(text: string): Ref[] {
  const refs = new Map<string, Ref>();
  /** Keeps one reference per type and id. */
  const add = (ref: Ref) => refs.set(`${ref.type}:${ref.id}`, ref);
  for (const [, symbol] of text.matchAll(/(?<![\p{L}\p{N}_])([A-Z]{2,5})(?![\p{L}\p{N}_])/gu)) {
    if (!NOT_TICKERS.has(symbol!)) add({ type: "ticker", id: symbol!, label: symbol! });
  }
  for (const { type, label, pattern } of NUMBERED) {
    for (const [, digits] of text.matchAll(pattern)) {
      add({ type, id: Number(digits), label: `${label} #${Number(digits)}` });
    }
  }
  const lower = text.toLowerCase();
  for (const [id, label] of Object.entries(AGENT_LABELS)) {
    if (lower.includes(id) || lower.includes(label.toLowerCase())) add({ type: "agent", id, label });
  }
  return [...refs.values()];
}

/** The final title for a provisional one (the first words of the message followed by "..."). */
export function finalTitle(provisional: string): string {
  if (provisional.toLowerCase().includes("portfolio")) return "Portfolio Analysis";
  const clean = provisional.replace(/\.\.\.$/, "").trim();
  let title = "";
  for (const word of clean.split(/\s+/).filter(Boolean)) {
    const longer = title ? `${title} ${word}` : word;
    if (Array.from(longer).length > 30) break;
    title = longer;
  }
  return title || Array.from(clean).slice(0, 30).join("");
}
