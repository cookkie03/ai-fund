// Accounts API client.
//
// Same-origin calls with `credentials: "same-origin"` so the browser session cookie is sent.
// A 401 calls `onUnauthorized` (the same path the rest of the app uses to return to login).
// Reuses `RuntimeClient.request` for error handling (unreachable, 502/503/504, non-ok detail).
//
// `docs/accounts-contract.md` is the source of truth for routes and shapes.

import { RuntimeClient } from "@/lib/runtime/client";
import type {
  Account,
  CreateAccount,
  PatchAccount,
  TestResult,
  UpsertLLMEndpoint,
  UpsertVendorCredential,
  Vendor,
} from "./types";

function seg(id: string, name?: string): string {
  return `/v1/accounts/${encodeURIComponent(id)}${name !== null && name !== undefined ? `/${encodeURIComponent(name)}` : ""}`;
}

export class AccountsClient extends RuntimeClient {
  constructor(baseUrl = "", onUnauthorized?: () => void) {
    super(baseUrl, onUnauthorized);
  }

  /** GET /v1/accounts → [Account] */
  async list(): Promise<Account[]> {
    return this.request<Account[]>("/v1/accounts", { credentials: "same-origin" });
  }

  /** POST /v1/accounts → Account (201) */
  async create(payload: CreateAccount): Promise<Account> {
    return this.request<Account>("/v1/accounts", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  /** PATCH /v1/accounts/{id} → Account */
  async patch(id: string, payload: PatchAccount): Promise<Account> {
    return this.request<Account>(seg(id), {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  /** DELETE /v1/accounts/{id}?confirm=true → { ok: true } */
  async remove(id: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(`${seg(id)}?confirm=true`, {
      method: "DELETE",
      credentials: "same-origin",
    });
  }

  /** POST /v1/accounts/{id}/restart → Account */
  async restart(id: string): Promise<Account> {
    return this.request<Account>(`${seg(id)}/restart`, {
      method: "POST",
      credentials: "same-origin",
    });
  }

  /** POST /v1/accounts/{id}/test { target } → { ok, detail } */
  async test(id: string, target: string): Promise<TestResult> {
    return this.request<TestResult>(`${seg(id)}/test`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    });
  }

  /** GET /v1/accounts/vendors → [Vendor] */
  async vendors(): Promise<Vendor[]> {
    return this.request<Vendor[]>("/v1/accounts/vendors", { credentials: "same-origin" });
  }

  /** PUT /v1/accounts/{id}/llm_endpoints/{name} → Account */
  async upsertLLMEndpoint(id: string, name: string, payload: UpsertLLMEndpoint): Promise<Account> {
    return this.request<Account>(`${seg(id)}/llm_endpoints/${encodeURIComponent(name)}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  /** DELETE /v1/accounts/{id}/llm_endpoints/{name} → Account */
  async deleteLLMEndpoint(id: string, name: string): Promise<Account> {
    return this.request<Account>(`${seg(id)}/llm_endpoints/${encodeURIComponent(name)}`, {
      method: "DELETE",
      credentials: "same-origin",
    });
  }

  /** PUT /v1/accounts/{id}/vendor_credentials/{field} → Account */
  async upsertVendorCredential(id: string, field: string, payload: UpsertVendorCredential): Promise<Account> {
    return this.request<Account>(`/v1/accounts/${encodeURIComponent(id)}/vendor_credentials/${encodeURIComponent(field)}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  /** DELETE /v1/accounts/{id}/vendor_credentials/{field} → Account */
  async deleteVendorCredential(id: string, field: string): Promise<Account> {
    return this.request<Account>(`/v1/accounts/${encodeURIComponent(id)}/vendor_credentials/${encodeURIComponent(field)}`, {
      method: "DELETE",
      credentials: "same-origin",
    });
  }

  /** PUT /v1/accounts/{id}/custom_keys/{name} → Account */
  async upsertCustomKey(id: string, name: string, payload: UpsertVendorCredential): Promise<Account> {
    return this.request<Account>(`/v1/accounts/${encodeURIComponent(id)}/custom_keys/${encodeURIComponent(name)}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  /** DELETE /v1/accounts/{id}/custom_keys/{name} → Account */
  async deleteCustomKey(id: string, name: string): Promise<Account> {
    return this.request<Account>(`/v1/accounts/${encodeURIComponent(id)}/custom_keys/${encodeURIComponent(name)}`, {
      method: "DELETE",
      credentials: "same-origin",
    });
  }
}
