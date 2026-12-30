import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  PROMPTS_DIR,
  ROLE_ALIASES,
  computePromptDiff,
  loadPrompt,
  normalizeAgentName,
} from "../../src/prompts/loader.ts";

const AGENTS = [
  "portfolio_manager",
  "market_analyst",
  "sentiment_analyst",
  "technical_analyst",
  "fundamental_analyst",
  "risk_analyst",
  "subagent",
];

test("every office agent has a prompt file, and it is a draft", () => {
  for (const agent of AGENTS) {
    const { text, hash } = loadPrompt(agent);
    assert.ok(text.length > 100, agent);
    assert.equal(hash.length, 64);
    assert.ok(text.trimStart().startsWith("<!-- DRAFT"), agent);
  }
});

test("role aliases load the same prompt as their canonical name", () => {
  for (const [alias, canonical] of ROLE_ALIASES) {
    assert.deepEqual(loadPrompt(alias), loadPrompt(canonical), alias);
  }
});

test("names are normalized: trimmed, lower case, ticker agents share one prompt", () => {
  assert.equal(normalizeAgentName("  PM "), "portfolio_manager");
  assert.equal(normalizeAgentName("portfolio-manager"), "portfolio_manager");
  assert.equal(normalizeAgentName("Ticker:AAPL"), "ticker_agent");
  assert.equal(normalizeAgentName("constructor"), "constructor");
});

test("an unknown agent is an error", () => {
  assert.throws(() => loadPrompt("nonexistent_agent_role"), /Prompt file not found/);
});

test("hashes are the SHA-256 of the text, stable, and different for each agent", () => {
  const hashes = new Set<string>();
  for (const agent of AGENTS) {
    const { text, hash } = loadPrompt(agent);
    assert.equal(loadPrompt(agent).hash, hash);
    assert.equal(hash, createHash("sha256").update(text, "utf8").digest("hex"));
    hashes.add(hash);
  }
  assert.equal(hashes.size, AGENTS.length);
});

test("the stored database version wins over the file", () => {
  /** A fake lookup of the stored prompt version. */
  const latestVersion = (agent: string) => (agent === "portfolio_manager" ? { text: "Stored v3.", version: 3 } : null);
  const stored = loadPrompt("pm", { latestVersion });
  assert.deepEqual(stored, {
    text: "Stored v3.",
    hash: createHash("sha256").update("Stored v3.", "utf8").digest("hex"),
    version: 3,
    fromFile: false,
  });
  assert.equal(loadPrompt("market", { latestVersion }).fromFile, true);
});

test("the prompt directory is the one with the markdown files", () => {
  assert.equal(loadPrompt("subagent", { promptsDir: PROMPTS_DIR }).text, loadPrompt("subagent").text);
});

test("prompt diff: nothing when the texts are equal", () => {
  assert.equal(computePromptDiff("same\n", "same\n"), "");
});

test("prompt diff: one changed line, as Python difflib writes it", () => {
  assert.equal(
    computePromptDiff("You are the Portfolio Manager v1.", "You are the Portfolio Manager v2."),
    // Python writes the last line without a line end, so the two lines join: kept as it is.
    "--- current\n+++ proposed\n@@ -1 +1 @@\n-You are the Portfolio Manager v1.+You are the Portfolio Manager v2.",
  );
});

test("prompt diff: two separate changes and their context", () => {
  const old = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\n";
  const updated = "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\n";
  assert.equal(
    computePromptDiff(old, updated),
    "--- current\n+++ proposed\n@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n d\n e\n@@ -11,3 +11,4 @@\n k\n l\n m\n+n\n",
  );
});
