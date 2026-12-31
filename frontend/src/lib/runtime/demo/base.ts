/** What every part of the demo data shares: the types of the answers, the clock and the companies. */
import type { CommandAnswer, CommandInput, CommandName, ReadAnswer, ReadName, ReadQuery } from "../client.ts"

/** A filter of a read as text, or `fallback` when it was not given. */
export const textOf = (value: string | number | boolean | undefined, fallback = "") => String(value || fallback)

/** The invented reads, by name: each one answers with the shape the program sends. */
export type DemoReads = { [N in ReadName]?: (query: ReadQuery<N>) => ReadAnswer<N> }
/** The commands the demo carries out, by name. */
export type DemoCommands = { [N in CommandName]?: (input: CommandInput<N>) => CommandAnswer<N> }

/** A record the demo does not have; the demo client turns it into the program's 404. */
export class NotFound extends Error {}

/** The name the program gives to the person who uses it: the pages show it as "You". */
export const HUMAN = "luca"

export const MIN = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000

/** Rounded to five minutes so the demo looks recently updated without changing on every render. */
export const NOW = Math.floor(Date.now() / (5 * MIN)) * (5 * MIN)
/** A time in milliseconds as the text the program sends. */
export const iso = (ts: number) => new Date(ts).toISOString()
/** The time this many milliseconds before now. */
export const ago = (ms: number) => iso(NOW - ms)
/** The time this many milliseconds after now. */
export const ahead = (ms: number) => iso(NOW + ms)
/** A number cut to some decimals. */
export const round = (n: number, digits = 2) => Number(n.toFixed(digits))

/** Random numbers that are the same on every reload, from a starting number. */
export function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

/** A number made from a text, always the same for the same text. */
export const hash = (text: string) => {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0
  return h
}

export type Company = { name: string; sector: string; industry: string; price: number; vol: number }

export const UNIVERSE: Record<string, Company> = {
  NVDA: { name: "NVIDIA Corp.", sector: "Technology", industry: "Semiconductors", price: 141.2, vol: 0.028 },
  MSFT: { name: "Microsoft Corp.", sector: "Technology", industry: "Software", price: 421.5, vol: 0.014 },
  AMD: { name: "Advanced Micro Devices", sector: "Technology", industry: "Semiconductors", price: 146.3, vol: 0.026 },
  AAPL: { name: "Apple Inc.", sector: "Technology", industry: "Consumer hardware", price: 229.0, vol: 0.016 },
  AVGO: { name: "Broadcom Inc.", sector: "Technology", industry: "Semiconductors", price: 218.4, vol: 0.021 },
  LLY: { name: "Eli Lilly & Co.", sector: "Health care", industry: "Pharmaceuticals", price: 812.0, vol: 0.018 },
  UNH: { name: "UnitedHealth Group", sector: "Health care", industry: "Insurance", price: 531.0, vol: 0.017 },
  JPM: { name: "JPMorgan Chase & Co.", sector: "Financials", industry: "Banks", price: 262.0, vol: 0.013 },
  XOM: { name: "Exxon Mobil Corp.", sector: "Energy", industry: "Integrated oil", price: 112.8, vol: 0.015 },
  COST: { name: "Costco Wholesale", sector: "Consumer staples", industry: "Retail", price: 968.0, vol: 0.012 },
  GOOGL: { name: "Alphabet Inc.", sector: "Communication", industry: "Internet", price: 196.4, vol: 0.017 },
  META: { name: "Meta Platforms", sector: "Communication", industry: "Internet", price: 604.2, vol: 0.019 },
  SPY: { name: "SPDR S&P 500 ETF", sector: "Index", industry: "ETF", price: 612.4, vol: 0.009 },
}

/** The company of a ticker; an unknown one gets plain made-up figures. */
export const companyOf = (ticker: string): Company =>
  UNIVERSE[ticker] ?? { name: ticker, sector: "Other", industry: "Other", price: 100, vol: 0.02 }
