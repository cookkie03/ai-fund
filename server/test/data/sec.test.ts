import assert from "node:assert/strict";
import { test } from "node:test";
import { insiderTrades } from "../../src/data/feeds.ts";
import { VendorRefused } from "../../src/data/vendors/http.ts";

test("without an identity the SEC is never asked, and the error says what to fill in", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await assert.rejects(insiderTrades({ settings: {}, credentials: {} }, "AAPL"), (error) =>
    error instanceof VendorRefused && /SEC user agent/.test(error.message));
  assert.equal(request.mock.callCount(), 0);
});
