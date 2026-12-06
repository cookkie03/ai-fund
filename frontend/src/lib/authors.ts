// Agent identities the Runtime uses. Display names and avatars live in the design system (ds/identity/agent-avatar).

/** A ticker agent's identity is `ticker:<SYM>` (ADR 0004). */
export const tickerAgentId = (symbol: string) => `ticker:${symbol.toUpperCase()}`;

export function tickerOf(actor: string | null | undefined): string | null {
  const m = /^ticker:(.+)$/i.exec((actor ?? "").trim());
  return m ? m[1].toUpperCase() : null;
}

/** The core trading team, in the order the office lists it. */
export const AGENT_IDS = ["portfolio_manager", "technical_analyst", "market_analyst", "sentiment_analyst", "fundamental_analyst", "risk_analyst"];
