/** Alpaca's news API (Benzinga articles), with the account's broker keys. */
import { z } from "zod";
import { toIso } from "../../clock.ts";
import type { NewsArticle } from "../contracts.ts";
import { fetchJson, VendorRefused, VendorUnavailable } from "./http.ts";

const page = z.object({
  news: z.array(
    z.object({
      headline: z.string(),
      source: z.string(),
      url: z.string().nullish(),
      created_at: z.iso.datetime({ offset: true }),
      symbols: z.array(z.string()).nullish(),
    }),
  ),
  next_page_token: z.string().nullish(),
});

const LIMIT = 200;

/** The articles about any of the symbols published in `[start, end)`, newest first, at most 200. */
export async function alpacaNews(
  symbols: string[],
  start: Date,
  end: Date,
  apiKey: string,
  secretKey: string,
): Promise<NewsArticle[]> {
  const wanted = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean))];
  if (wanted.length === 0 || !(start < end)) throw new Error("news query requires a symbol and ordered bounds");
  if (!apiKey || !secretKey) throw new VendorRefused("alpaca: ALPACA_API_KEY or ALPACA_SECRET_KEY is missing");
  const headers = { "APCA-API-KEY-ID": apiKey, "APCA-API-SECRET-KEY": secretKey };
  const articles: NewsArticle[] = [];
  let token = "";
  do {
    const query = new URLSearchParams({
      symbols: wanted.join(","),
      start: toIso(start),
      end: toIso(end),
      limit: String(Math.min(50, LIMIT - articles.length)),
    });
    if (token) query.set("page_token", token);
    const url = `https://data.alpaca.markets/v1beta1/news?${query}`;
    let answer;
    try {
      answer = await fetchJson("alpaca", url, page, { headers });
    } catch (error) {
      if (error instanceof VendorUnavailable && error.message.endsWith("HTTP 403")) {
        throw new VendorRefused("alpaca: the keys were refused");
      }
      throw error;
    }
    for (const item of answer.news) {
      const tagged = (item.symbols ?? []).map((symbol) => symbol.toUpperCase());
      const published = new Date(item.created_at);
      if (!item.url || !item.headline || !item.source || !wanted.some((s) => tagged.includes(s))) continue;
      if (published < start || published >= end) continue;
      articles.push({
        headline: item.headline,
        summary: null,
        url: item.url,
        published_at: toIso(published),
        source: item.source,
        symbols: tagged,
      });
    }
    token = answer.news.length ? (answer.next_page_token ?? "") : "";
  } while (token && articles.length < LIMIT);
  return articles;
}
