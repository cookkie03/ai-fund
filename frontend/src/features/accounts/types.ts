// Account management contract: `docs/accounts-contract.md` is the source of truth.
// Secrets are write-only: responses never contain a key, only `*_last4` / `*_set`.

export type AccountStatus = "running" | "stopped" | "needs_setup" | "error";

export type Account = {
  id: string;
  name: string;
  status: AccountStatus;
  status_detail: string | null;
  missing: string[];
  pending_restart: boolean;
  runtime_base: string;
  broker: { kind: string; url: string | null; key_last4: string | null; secret_set: boolean } | null;
  llm_endpoints: LLMEndpoint[];
  vendor_credentials: VendorCredential[];
  custom_keys: CustomKey[];
  created_at: string;
};

export type LLMEndpoint = {
  name: string;
  base_url: string;
  model: string | null;
  key_last4: string | null;
  is_default: boolean;
};

export type VendorCredential = {
  field: string;
  vendor: string;
  last4: string | null;
};

export type CustomKey = {
  name: string;
  last4: string | null;
};

export type VendorField = {
  name: string;
  required: boolean;
};

export type Vendor = {
  vendor: string;
  fields: VendorField[];
  commands: number;
};

export type TestResult = { ok: boolean; detail: string };

export type CreateAccount = {
  name: string;
  broker_url: string;
  broker_key: string;
  broker_secret: string;
};

export type PatchAccount = {
  name?: string;
  broker_url?: string;
  broker_key?: string;
  broker_secret?: string;
};

export type UpsertLLMEndpoint = {
  base_url: string;
  api_key?: string;
  model?: string;
  is_default?: boolean;
};

export type UpsertVendorCredential = { value: string };

export type TestTarget = "broker" | `llm:${string}` | `vendor:${string}`;
