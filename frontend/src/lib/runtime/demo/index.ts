/** All the invented data of the public demo. */
import { assistantReads } from "./assistant.ts"
import type { DemoReads } from "./base.ts"
import { dossierReads } from "./dossiers.ts"
import { marketReads } from "./market.ts"
import { newsReads } from "./news.ts"
import { officeReads } from "./office.ts"
import { orderReads } from "./orders.ts"
import { portfolioReads } from "./portfolio.ts"
import { riskReads } from "./risk.ts"
import { settingsReads } from "./settings.ts"
import { watchlistReads } from "./watchlist.ts"

export { NotFound } from "./base.ts"
export { demoCommands } from "./commands.ts"

export const demoReads: DemoReads = {
  ...marketReads,
  ...portfolioReads,
  ...riskReads,
  ...orderReads,
  ...officeReads,
  ...dossierReads,
  ...assistantReads,
  ...newsReads,
  ...settingsReads,
  ...watchlistReads,
}
