/** "Test connection" of an account (broker, LLM endpoint, vendor key) and the vendors that need a key. */
import { alpacaBroker, type AlpacaCredentials } from "../brokers/alpaca.ts";
import type { Broker } from "../brokers/types.ts";
import { ROUTES, VENDORS } from "../data/routes.ts";
import { errorText, logger } from "../log.ts";
import { getSecret, listLlmEndpoints, listSecretLast4 } from "../storage/control-secrets.ts";
import { getAccount, type ControlStore } from "../storage/control.ts";

const log = logger("api.account-checks");

export type CheckOptions = {
  fetch?: typeof fetch;
  createBroker?: (credentials: AlpacaCredentials) => Pick<Broker, "getAccount">;
};
export type CheckResult = { ok: boolean; detail: string };

/** A successful check result with its explanation. */
const passed = (detail: string): CheckResult => ({ ok: true, detail });
/** A failed check result with its explanation. */
const failed = (detail: string): CheckResult => ({ ok: false, detail });

/** Checks that the saved broker keys can read the broker account. */
async function testBroker(store: ControlStore, accountId: string, options: CheckOptions): Promise<CheckResult> {
  const apiKey = getSecret(store, accountId, "broker", "api_key");
  const secretKey = getSecret(store, accountId, "broker", "secret_key");
  const tradingUrl = getAccount(store, accountId)?.broker_url;
  if (!apiKey || !secretKey || !tradingUrl) return failed("Incomplete broker credentials");
  try {
    await (options.createBroker ?? alpacaBroker)({ apiKey, secretKey, tradingUrl }).getAccount();
    return passed("Broker account reached");
  } catch (error) {
    log.warning("Broker test failed", error);
    return failed(`Broker unreachable: ${errorText(error)}`);
  }
}

/** Checks that a saved LLM endpoint answers with its key. */
async function testLlm(store: ControlStore, accountId: string, name: string, options: CheckOptions) {
  const endpoint = listLlmEndpoints(store, accountId).find((one) => one.name === name);
  if (!endpoint) return failed(`LLM endpoint '${name}' not found`);
  const key = getSecret(store, accountId, "llm", name);
  if (!key) return failed("LLM API key not configured");
  try {
    const response = await (options.fetch ?? fetch)(`${endpoint.base_url.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "manual", // a redirect would take the key to another host
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return response.ok ? passed("LLM endpoint reached") : failed(`LLM endpoint HTTP ${response.status}`);
  } catch (error) {
    // Only the kind of error: the text of a bad header value contains the key.
    const kind = error instanceof Error ? ((error.cause as { code?: string } | undefined)?.code ?? error.name) : "Error";
    log.warning(`LLM test failed: ${kind}`);
    return failed(`LLM endpoint unreachable: ${kind}`);
  }
}

/** Only looks for a saved key: a call to the vendor could use its quota. */
function testVendor(store: ControlStore, accountId: string, vendor: string): CheckResult {
  const found = listSecretLast4(store, accountId).some(({ kind, name }) => {
    const field = name.toLowerCase();
    return kind === "vendor" && (field === vendor || field.startsWith(`${vendor}_`));
  });
  return found ? passed(`Vendor credentials ${vendor} configured`) : failed(`No credential configured for ${vendor}`);
}

/** Tries `broker`, `llm:<name>` or `vendor:<vendor>`; no key ever appears in the answer. */
export async function testConnection(
  store: ControlStore,
  accountId: string,
  target: string,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const asked = target.trim();
  const wanted = asked.toLowerCase();
  if (wanted === "broker") return testBroker(store, accountId, options);
  if (wanted.startsWith("llm:")) return testLlm(store, accountId, asked.slice("llm:".length), options);
  if (wanted.startsWith("vendor:")) return testVendor(store, accountId, wanted.slice("vendor:".length));
  return failed(`Unknown target: ${wanted}`);
}

/** The vendors whose keys are saved as vendor credentials (the broker's keys are saved as such). */
export function listKeyVendors() {
  return Object.entries(VENDORS).flatMap(([vendor, { needs_key, credentials }]) => {
    if (!needs_key || vendor === "alpaca") return [];
    const commands = Object.values(ROUTES).filter((route) => route.vendors.some((name) => name === vendor)).length;
    return [{ vendor, fields: credentials.map((name) => ({ name, required: true })), commands }];
  });
}
