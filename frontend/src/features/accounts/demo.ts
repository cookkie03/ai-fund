/** The invented accounts of the public demo. */
import type { Account, Vendor } from "./api"

/** The date of some days ago, as text. */
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()

export const DEMO_VENDORS: Vendor[] = [
  { vendor: "fmp", fields: [{ name: "fmp_api_key", required: true }], commands: 12 },
  { vendor: "fred", fields: [{ name: "fred_api_key", required: true }], commands: 6 },
]

export const DEMO_ACCOUNTS: Account[] = [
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
    created_at: daysAgo(10),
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
    created_at: daysAgo(5),
  },
]
