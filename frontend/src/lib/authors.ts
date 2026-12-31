// Agent identities the Runtime uses. Display names and avatars live in the design system (ds/identity/agent-avatar).

/** The ticker of a ticker agent, for example "ticker:nvda" gives "NVDA"; null for any other name. */
export function tickerOf(actor: string | null | undefined): string | null {
  const m = /^ticker:(.+)$/i.exec((actor ?? "").trim());
  return m ? m[1].toUpperCase() : null;
}

/** The core trading team, in the order the office lists it. */
