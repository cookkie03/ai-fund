import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { fetchJson, fetchText, toNumber, VendorRefused, VendorUnavailable } from "../../../src/data/vendors/http.ts";
import { serve } from "./fake.ts";

test("errors say what happened and never hold the query string", async () => {
  serve([
    ["/limit", new Response("", { status: 429, headers: { "retry-after": "7" } })],
    ["/key", new Response("", { status: 401 })],
    ["/gone", new Response("", { status: 404 })],
    ["/text", "<html>"],
    ["/shape", "{}"],
  ]);
  await assert.rejects(fetchText("https://a.test/limit?api_key=secret"), (error: unknown) => {
    assert.ok(error instanceof VendorUnavailable);
    assert.equal(error.retryAfterMs, 7000);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  await assert.rejects(fetchText("https://b.test/key"), VendorRefused);
  assert.equal(await fetchText("https://c.test/gone"), null);
  await assert.rejects(fetchJson("x", "https://d.test/text", z.object({})), VendorUnavailable);
  await assert.rejects(fetchJson("x", "https://e.test/shape", z.object({ rows: z.array(z.string()) })),
    /changed its format at rows/);
});

test("numbers written by vendors", () => {
  assert.equal(toNumber("3.1%"), 3.1);
  assert.equal(toNumber("-1,234.5"), -1234.5);
  for (const unreadable of ["", "-", "1.6M", "&nbsp;", null, Number.NaN]) assert.equal(toNumber(unreadable), null);
});
