/** The market data the agent tools read; the data package implements it. */

/** One price bar, oldest first in a list. */
export type Bar = { ts: string; o: number; h: number; l: number; c: number; v: number; [key: string]: unknown };

/** The latest daily bar as a quote. */
export type Quote = {
  symbol: string;
  price: number;
  close?: number;
  high?: number;
  low?: number;
  volume?: number;
  ts?: string | null;
};

/** A row of the data cache, with the keys of its table. */
export type DataRow = Record<string, unknown>;

/**
 * Every method may call a vendor, so all are async. A method rejects when the source cannot be read:
 * an empty answer means "there is nothing".
 */
export type MarketData = {
  /** Rejects when there is no real price: a price is never invented. */
  quote(symbol: string): Promise<Quote>;
  /** The most recent `limit` bars (default 100) of `interval` (default "1d"). */
  ohlcv(symbol: string, interval?: string, limit?: number): Promise<Bar[]>;
  news(query: { symbol?: string; theme?: string; limit?: number }): Promise<DataRow[]>;
  ratings(symbol: string): Promise<DataRow[]>;
  insiders(symbol: string, limit?: number): Promise<DataRow[]>;
  financials(symbol: string): Promise<DataRow>;
  ratios(symbol: string): Promise<DataRow>;
  earningsDates(symbol: string): Promise<DataRow[]>;
  macro(seriesId: string): Promise<DataRow[]>;
  /** The next events, soonest first. */
  econCalendar(limit?: number): Promise<DataRow[]>;
  sectorPerf(): Promise<DataRow[]>;
};
