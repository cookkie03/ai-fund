// In-memory demo accounts so the Settings → Accounts page renders in the demo build
// (VITE_DEMO=1) without any network call to a Runtime or broker.
//
// Mirrors the shapes in docs/accounts-contract.md. Every figure here is invented.

import type { RuntimeTarget } from "@/lib/runtime/provider";
import type {
  Account,
  CreateAccount,
  CustomKey,
  LLMEndpoint,
  PatchAccount,
  TestResult,
  UpsertLLMEndpoint,
  UpsertVendorCredential,
  Vendor,
  VendorCredential,
  VendorField,
} from "./types";

const iso = (ts: number) => new Date(ts).toISOString();
const NOW = Date.now();

const vendorField = (name: string, required = false): VendorField => ({ name, required });

const vendors: Vendor[] = [
  { vendor: "fmp", fields: [vendorField("fmp_api_key", true)], commands: 12 },
  { vendor: "fred", fields: [vendorField("fred_api_key")], commands: 6 },
  { vendor: "nasdaq", fields: [vendorField("nasdaq_api_key")], commands: 4 },
  { vendor: "tiingo", fields: [vendorField("tiingo_token")], commands: 9 },
  { vendor: "yahoo", fields: [], commands: 8 },
  { vendor: "other", fields: [vendorField("custom_data_key")], commands: 0 },
];

let accounts: Account[] = [
  {
    id: "acc_demo_paper",
    name: "Demo paper account",
    status: "running",
    status_detail: null,
    missing: [],
    pending_restart: false,
    runtime_base: "/acct/acc_demo_paper",
    broker: { kind: "alpaca", url: "https://paper-api.alpaca.markets", key_last4: "4R4Q", secret_set: true },
    llm_endpoints: [
      { name: "openrouter", base_url: "https://openrouter.ai/api/v1", model: "openrouter/free", key_last4: "b902", is_default: true },
    ],
    vendor_credentials: [{ field: "fmp_api_key", vendor: "fmp", last4: "a1b2" }],
    custom_keys: [{ name: "my_custom_key", last4: "1234" }],
    created_at: iso(NOW - 10 * 24 * 60 * 60 * 1000),
  },
  {
    id: "acc_demo_stopped",
    name: "Demo stopped account",
    status: "stopped",
    status_detail: "Missing broker secret key",
    missing: ["broker_secret"],
    pending_restart: false,
    runtime_base: "/acct/acc_demo_stopped",
    broker: { kind: "alpaca", url: "https://api.alpaca.markets", key_last4: "K9m2", secret_set: false },
    llm_endpoints: [],
    vendor_credentials: [],
    custom_keys: [],
    created_at: iso(NOW - 5 * 24 * 60 * 60 * 1000),
  },
];

export function demoAccounts(): Account[] {
  return [...accounts];
}

export function demoVendors(): Vendor[] {
  return [...vendors];
}

export function demoTargets(): RuntimeTarget[] {
  return accounts.map((a) => ({ id: a.id, url: a.runtime_base, label: a.name }));
}

function find(id: string) {
  return accounts.findIndex((a) => a.id === id);
}

function last4(v: string | null | undefined): string | null {
  if (!v) return null;
  return v.slice(-4);
}

export function demoCreateAccount(payload: CreateAccount): Account {
  const id = `acc_demo_${Date.now()}`;
  const account: Account = {
    id,
    name: payload.name,
    status: "needs_setup",
    status_detail: "Missing broker secret key",
    missing: ["broker_secret"],
    pending_restart: false,
    runtime_base: `/acct/${id}`,
    broker: payload.broker_url
      ? { kind: "alpaca", url: payload.broker_url, key_last4: last4(payload.broker_key) ?? null, secret_set: !!payload.broker_secret }
      : null,
    llm_endpoints: [],
    vendor_credentials: [],
    custom_keys: [],
    created_at: iso(Date.now()),
  };
  accounts.push(account);
  return account;
}

export function demoPatchAccount(id: string, payload: PatchAccount): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const a = accounts[i];
  const next: Account = { ...a };
  if (payload.name !== undefined) next.name = payload.name;
  if (payload.broker_url !== undefined || payload.broker_key !== undefined || payload.broker_secret !== undefined) {
    const url = payload.broker_url ?? a.broker?.url ?? null;
    const key = payload.broker_key ?? "";
    const secret = payload.broker_secret ?? "";
    next.broker = url
      ? { kind: "alpaca", url, key_last4: last4(key) ?? a.broker?.key_last4 ?? null, secret_set: !!secret || Boolean(a.broker?.secret_set) }
      : null;
    next.pending_restart = true;
    next.status = "needs_setup";
    next.status_detail = "Pending restart after broker change";
    next.missing = [];
  }
  accounts[i] = next;
  return next;
}

export function demoDeleteAccount(id: string): { ok: boolean } {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  accounts.splice(i, 1);
  return { ok: true };
}

export function demoRestartAccount(id: string): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const a = accounts[i];
  const next: Account = { ...a, pending_restart: false, status: "running", status_detail: null, missing: [] };
  accounts[i] = next;
  return next;
}

export function demoTestAccount(id: string, target: string): TestResult {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  return { ok: true, detail: `Demo: ${target} connection simulated.` };
}

export function demoUpsertLLMEndpoint(id: string, name: string, payload: UpsertLLMEndpoint): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const a = accounts[i];
  const next: Account = { ...a };
  const existing = next.llm_endpoints.findIndex((e) => e.name === name);
  const endpoint: LLMEndpoint = {
    name,
    base_url: payload.base_url,
    model: payload.model ?? null,
    key_last4: last4(payload.api_key) ?? null,
    is_default: payload.is_default ?? false,
  };
  if (existing === -1) next.llm_endpoints.push(endpoint);
  else next.llm_endpoints[existing] = endpoint;
  if (endpoint.is_default) next.llm_endpoints.forEach((e) => { if (e.name !== name) e.is_default = false; });
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}

export function demoDeleteLLMEndpoint(id: string, name: string): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const next: Account = { ...accounts[i] };
  next.llm_endpoints = next.llm_endpoints.filter((e) => e.name !== name);
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}

export function demoUpsertVendorCredential(id: string, field: string, payload: UpsertVendorCredential): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const next: Account = { ...accounts[i] };
  const vendor = vendors.find((v) => v.fields.some((f) => f.name === field));
  const existing = next.vendor_credentials.findIndex((c) => c.field === field);
  const credential: VendorCredential = { field, vendor: vendor?.vendor ?? "unknown", last4: last4(payload.value) ?? null };
  if (existing === -1) next.vendor_credentials.push(credential);
  else next.vendor_credentials[existing] = credential;
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}

export function demoDeleteVendorCredential(id: string, field: string): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const next: Account = { ...accounts[i] };
  next.vendor_credentials = next.vendor_credentials.filter((c) => c.field !== field);
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}

export function demoUpsertCustomKey(id: string, name: string, payload: UpsertVendorCredential): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const next: Account = { ...accounts[i] };
  const existing = next.custom_keys.findIndex((c) => c.name === name);
  const key: CustomKey = { name, last4: last4(payload.value) ?? null };
  if (existing === -1) next.custom_keys.push(key);
  else next.custom_keys[existing] = key;
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}

export function demoDeleteCustomKey(id: string, name: string): Account {
  const i = find(id);
  if (i === -1) throw new Error("Account not found");
  const next: Account = { ...accounts[i] };
  next.custom_keys = next.custom_keys.filter((c) => c.name !== name);
  next.pending_restart = true;
  accounts[i] = next;
  return next;
}
