import assert from "node:assert/strict";
import { test } from "node:test";
import { askInOrder, ROUTES, VENDORS, vendorOrder } from "../../src/data/routes.ts";
import { VendorRefused, VendorUnavailable } from "../../src/data/vendors/http.ts";

test("the stored order is used; dropped paid vendors are skipped, and with none left the defaults", () => {
  assert.deepEqual(vendorOrder("macro_calendar", "bea, Nasdaq"), ["bea", "nasdaq"]);
  assert.deepEqual(vendorOrder("fundamentals", "fmp,yfinance"), ["yfinance"]);
  assert.deepEqual(vendorOrder("prices", "fmp"), ["yfinance"]);
  assert.deepEqual(vendorOrder("news", undefined), ["alpaca"]);
});

test("every default and every possible vendor is in the catalog", () => {
  for (const route of Object.values(ROUTES)) {
    assert.ok(route.defaults.every((vendor) => route.vendors.includes(vendor)));
    assert.ok(route.vendors.every((vendor) => vendor in VENDORS));
  }
  assert.deepEqual(VENDORS.fred.credentials, ["fred_api_key"]);
});

test("the next vendor is asked when one is unavailable or refuses, not when it answered nothing", async () => {
  const asked: string[] = [];
  const answer = await askInOrder(["sec", "fred", "yfinance"], async (vendor) => {
    asked.push(vendor);
    if (vendor === "sec") throw new VendorUnavailable("down");
    if (vendor === "fred") throw new VendorRefused("no key");
    return [];
  });
  assert.deepEqual([answer, asked], [[], ["sec", "fred", "yfinance"]]);
  assert.deepEqual(await askInOrder(["sec", "yfinance"], async (vendor) => vendor), "sec");
  await assert.rejects(askInOrder(["sec"], async () => { throw new VendorUnavailable("down"); }), /down/);
  await assert.rejects(askInOrder(["sec", "yfinance"], async () => { throw new TypeError("bug"); }), TypeError);
});
