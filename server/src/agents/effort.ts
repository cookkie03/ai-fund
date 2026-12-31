/** Reasoning effort: which levels a model accepts, and the one closest to the level chosen in Settings. */

import { z } from "zod";
import { errorText, logger } from "../log.ts";

const log = logger("agents.effort");

// Every level known today, from the least to the most reasoning.
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const modelList = z.object({ data: z.array(z.unknown()) });
const modelEntry = z.object({
  id: z.string(),
  reasoning: z.object({ supported_efforts: z.array(z.string()).nullish() }).nullish(),
});

/**
 * The levels the provider declares for the model, or an empty list if it declares none.
 * OpenRouter lists them in `GET /models`: `{"id": "x", "reasoning": {"supported_efforts": ["high", "low"]}}`.
 */
export async function providerEfforts(
  endpoint: string,
  apiKey: string,
  model: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const timeout = AbortSignal.timeout(5000);
  try {
    const response = await fetch(`${endpoint}/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const entries = modelList.parse(await response.json()).data;
    const entry = entries.find((item) => modelEntry.safeParse(item).data?.id === model);
    return entry === undefined ? [] : (modelEntry.parse(entry).reasoning?.supported_efforts ?? []);
  } catch (error) {
    // Not every OpenAI-compatible server has this list: the agent runs with the chosen level.
    log.warning(`Effort levels of ${model} not readable: ${errorText(error)}`);
    return [];
  }
}

/**
 * The supported level nearest to `wanted`; between two equally near, the lower (cheaper) one.
 * Example: `closestEffort("medium", ["high", "minimal"])` is `"high"`.
 */
export function closestEffort(wanted: string, supported: string[]): string {
  const known = LEVELS.filter((level) => level !== "none" && supported.includes(level));
  const target = LEVELS.indexOf(wanted);
  if (known.length === 0 || target < 0) return wanted;
  /** How far a reasoning level is from the wanted one, counted in steps. */
  const distance = (level: string) => Math.abs(LEVELS.indexOf(level) - target);
  return known.reduce((best, level) => (distance(level) < distance(best) ? level : best));
}
