/** Loads the system prompts of the agents: from the database when it has a version, else from the markdown file. */
import { createHash } from "node:crypto";
import { statSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder of the prompt markdown files. */
export const PROMPTS_DIR = dirname(fileURLToPath(import.meta.url));

/** Short role names and their canonical agent names. */
export const ROLE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["pm", "portfolio_manager"],
  ["portfolio-manager", "portfolio_manager"],
  ["market", "market_analyst"],
  ["sentiment", "sentiment_analyst"],
  ["technical", "technical_analyst"],
  ["fundamental", "fundamental_analyst"],
  ["risk", "risk_analyst"],
  ["bridge", "bridge"],
]);

/** The newest stored version of an agent's prompt, or `null`. Callers pass `latestPromptVersion(db, agent)`. */
export type LatestVersion = (agent: string) => { text: string; version: number } | null;

/** A loaded prompt: `version` is 0 and `fromFile` is true when the prompt comes from the markdown file. */
export type LoadedPrompt = { text: string; hash: string; version: number; fromFile: boolean };

/** The canonical agent name: `ticker:XYZ` is `ticker_agent`, role aliases resolve, the rest is lower case. */
export function normalizeAgentName(agentName: string): string {
  const normalized = agentName.trim().toLowerCase();
  if (normalized.startsWith("ticker:")) return "ticker_agent";
  return ROLE_ALIASES.get(normalized) ?? normalized;
}

/** The SHA-256 fingerprint of a text. */
function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Loads the system prompt of an agent. The database version wins when `latestVersion` finds one; otherwise
 * the markdown file `<promptsDir>/<canonical name>.md` is read. Throws when neither exists.
 */
export function loadPrompt(
  agentName: string,
  options: { promptsDir?: string; latestVersion?: LatestVersion } = {},
): LoadedPrompt {
  const canonicalName = normalizeAgentName(agentName);
  const row = options.latestVersion?.(canonicalName);
  if (row) return { text: row.text, hash: sha256(row.text), version: row.version, fromFile: false };

  const promptPath = join(options.promptsDir ?? PROMPTS_DIR, `${canonicalName}.md`);
  if (!statSync(promptPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Prompt file not found for agent '${agentName}' at ${promptPath}`);
  }
  // Python reads text mode: "\r\n" and "\r" become "\n", and the hash covers the converted text.
  const text = readFileSync(promptPath, "utf8").replace(/\r\n?/g, "\n");
  return { text, hash: sha256(text), version: 0, fromFile: true };
}
