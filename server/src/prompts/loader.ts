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

/** Lines with their line ends, as Python `splitlines(keepends=True)` gives them for "\n" text. */
function linesOf(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

type Opcode = { tag: "equal" | "replace" | "delete" | "insert"; i1: number; i2: number; j1: number; j2: number };

/** Opcodes that turn the lines `a` into `b`, from a longest common subsequence of lines. */
function opcodesOf(a: string[], b: string[]): Opcode[] {
  const n = a.length;
  const m = b.length;
  // common[i][j]: length of the common subsequence of a[i:] and b[j:]
  const common = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const ops: Opcode[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const i1 = i;
    const j1 = j;
    if (i < n && j < m && a[i] === b[j]) {
      while (i < n && j < m && a[i] === b[j]) {
        i++;
        j++;
      }
      ops.push({ tag: "equal", i1, i2: i, j1, j2: j });
      continue;
    }
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) break;
      if (j >= m || (i < n && common[i + 1]![j]! >= common[i]![j + 1]!)) i++;
      else j++;
    }
    const tag = i > i1 && j > j1 ? "replace" : i > i1 ? "delete" : "insert";
    ops.push({ tag, i1, i2: i, j1, j2: j });
  }
  return ops;
}

/** The unchanged lines around each change, three on each side; far-apart changes start new groups. */
function groupedOpcodes(ops: Opcode[], context: number): Opcode[][] {
  const codes = ops.map((op) => ({ ...op }));
  const first = codes[0];
  if (first?.tag === "equal") {
    first.i1 = Math.max(first.i1, first.i2 - context);
    first.j1 = Math.max(first.j1, first.j2 - context);
  }
  const last = codes[codes.length - 1];
  if (last?.tag === "equal") {
    last.i2 = Math.min(last.i2, last.i1 + context);
    last.j2 = Math.min(last.j2, last.j1 + context);
  }
  const groups: Opcode[][] = [];
  let group: Opcode[] = [];
  for (const code of codes) {
    if (code.tag === "equal" && code.i2 - code.i1 > 2 * context) {
      group.push({ ...code, i2: Math.min(code.i2, code.i1 + context), j2: Math.min(code.j2, code.j1 + context) });
      groups.push(group);
      group = [];
      code.i1 = Math.max(code.i1, code.i2 - context);
      code.j1 = Math.max(code.j1, code.j2 - context);
    }
    group.push(code);
  }
  if (group.length > 0 && !(group.length === 1 && group[0]!.tag === "equal")) groups.push(group);
  return groups;
}

/** A hunk range as the unified diff format writes it, for example `3,4` or `7`. */
function formatRange(start: number, stop: number): string {
  const length = stop - start;
  if (length === 1) return `${start + 1}`;
  return `${length === 0 ? start : start + 1},${length}`;
}

/** Unified diff of two prompt texts, labelled "current" and "proposed"; empty when they are equal. */
export function computePromptDiff(oldText: string, newText: string): string {
  const a = linesOf(oldText);
  const b = linesOf(newText);
  const groups = groupedOpcodes(opcodesOf(a, b), 3);
  if (groups.length === 0) return "";
  const out = ["--- current\n", "+++ proposed\n"];
  for (const group of groups) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    out.push(`@@ -${formatRange(first.i1, last.i2)} +${formatRange(first.j1, last.j2)} @@\n`);
    for (const op of group) {
      if (op.tag === "equal") out.push(...a.slice(op.i1, op.i2).map((line) => ` ${line}`));
      if (op.tag === "replace" || op.tag === "delete") out.push(...a.slice(op.i1, op.i2).map((line) => `-${line}`));
      if (op.tag === "replace" || op.tag === "insert") out.push(...b.slice(op.j1, op.j2).map((line) => `+${line}`));
    }
  }
  return out.join("");
}
