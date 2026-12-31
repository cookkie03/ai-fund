import assert from "node:assert/strict";
import { test } from "node:test";
import { type Spellings, withSpellings } from "../../src/data/spellings.ts";

/** A fake spelling resolver that logs what it is told. */
function resolver(log: string[]): Spellings {
  return {
    resolve: () => ["BRK.B", "BRK-B"],
    remember: (_vendor, _symbol, spelling) => log.push(`remember ${spelling}`),
    forgetFailure: () => log.push("forget"),
  };
}

test("the spelling that answers is remembered", async () => {
  const log: string[] = [];
  const answer = await withSpellings(resolver(log), "yfinance", "BRK.B", "",
    async (spelling) => (spelling === "BRK-B" ? "found" : ""), (value) => !value);
  assert.deepEqual([answer, log], ["found", ["remember BRK-B"]]);
});

test("nothing anywhere is empty; a failure with nothing found is an error", async () => {
  const log: string[] = [];
  assert.equal(await withSpellings(resolver(log), "v", "BRK.B", "", async () => "", (value) => !value), "");
  await assert.rejects(withSpellings(resolver(log), "v", "BRK.B", "", async (spelling) => {
    if (spelling === "BRK.B") throw new Error("boom");
    return "";
  }, (value) => !value), /boom/);
  assert.deepEqual(log, ["forget", "forget"]);
});
