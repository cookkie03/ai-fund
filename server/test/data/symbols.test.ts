import assert from "node:assert/strict";
import { test } from "node:test";
import { issuerSiblings } from "../../src/data/issuer-siblings.ts";
import { symbolResolver, symbolVariants } from "../../src/data/symbols.ts";
import { world } from "./cache-world.ts";

test("variants of a symbol", () => {
  assert.deepEqual(symbolVariants("XYZ.A"), ["XYZ.A", "XYZ-A", "XYZ/A", "XYZ A", "XYZA"]);
  assert.deepEqual(symbolVariants(" aapl "), ["AAPL"]);
});

test("the spelling that worked comes first; after a failed scan only the symbol, for a day", () => {
  const { db } = world();
  let now = new Date("2026-12-09T17:00:00Z");
  /** A symbol resolver with the test clock. */
  const resolver = () => symbolResolver(db, () => now);
  resolver().remember("yfinance", "BRK.B", "BRK-B");
  assert.equal(resolver().resolve("YFinance", "brk.b")[0], "BRK-B");
  resolver().forgetFailure("yfinance", "XYZ.A");
  assert.deepEqual(resolver().resolve("yfinance", "XYZ.A"), ["XYZ.A"]);
  now = new Date("2026-12-10T17:00:01Z");
  assert.equal(resolver().resolve("yfinance", "XYZ.A").length, 5);
});

test("sibling share classes: same issuer and same root, learned once", async () => {
  const { db } = world();
  let loads = 0;
  /** A fake company list that counts how often it is loaded. */
  const companies = async () => {
    loads += 1;
    return [
      { ticker: "XYZ-A", cik: 1 }, { ticker: "XYZ-B", cik: 1 }, { ticker: "OTHER", cik: 1 },
      { ticker: "QQQX", cik: 2 }, { ticker: "QQQY", cik: 2 },
    ];
  };
  /** A fixed test time. */
  const clock = () => new Date("2026-12-09T17:00:00Z");
  assert.deepEqual(await issuerSiblings(db, "XYZ.B", companies, clock), ["XYZ.A"]);
  assert.deepEqual(await issuerSiblings(db, "XYZ.B", companies, clock), ["XYZ.A"]);
  assert.deepEqual(await issuerSiblings(db, "QQQX", companies, clock), ["QQQY"]);
  assert.deepEqual(await issuerSiblings(db, "NONE", companies, clock), []);
  assert.equal(loads, 3);
});

test("a failed SEC list is tried again after six hours", async () => {
  const { db } = world();
  let now = new Date("2026-12-09T17:00:00Z");
  let loads = 0;
  /** A company list that always fails. */
  const companies = async () => {
    loads += 1;
    throw new Error("down");
  };
  await issuerSiblings(db, "XYZ.B", companies, () => now);
  await issuerSiblings(db, "XYZ.B", companies, () => now);
  assert.equal(loads, 1);
  now = new Date("2026-12-09T23:00:01Z");
  await issuerSiblings(db, "XYZ.B", companies, () => now);
  assert.equal(loads, 2);
});

test("news is asked for the sibling classes too and tagged with the symbol", async () => {
  let asked: string[] = [];
  const { cache } = world(undefined, {
    companies: async () => [{ ticker: "XYZ-A", cik: 1 }, { ticker: "XYZ-B", cik: 1 }],
    news: async (_account, symbols) => {
      asked = symbols;
      return [{ headline: "h", summary: "", url: "https://example.com/1", published_at: "2026-12-09T10:00:00Z", source: "s", symbols: ["XYZ.A"] }];
    },
  });
  const [article] = await cache.fetchNews(["xyz.b"], new Date("2026-12-01"), new Date("2026-12-09"));
  assert.deepEqual(asked, ["XYZ.B", "XYZ.A"]);
  assert.deepEqual(article!.symbols, ["XYZ.A", "XYZ.B"]);
  const stored = await cache.get("news", "XYZ.B");
  assert.equal(stored.rows.length, 1);
});
