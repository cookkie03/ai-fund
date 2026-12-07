// TanStack Query hooks for the accounts API. All routes of docs/accounts-contract.md.
//
// Account management lives at the origin root (`/v1/accounts*`), not under a per-account runtime
// base, so these queries/mutations are keyed on `["accounts"]` (no target id). A 401 expires the
// session exactly like the rest of the app (RuntimeClient.request → onUnauthorized).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { toast } from "sonner";
import { useRuntime } from "@/lib/runtime/provider";
import { AccountsClient } from "./api";
import type {
  Account,
  CreateAccount,
  CustomKey,
  PatchAccount,
  TestResult,
  UpsertLLMEndpoint,
  UpsertVendorCredential,
  Vendor,
} from "./types";

function clientOf(onUnauthorized?: () => void) {
  return new AccountsClient("", onUnauthorized);
}

/** The full account list. In the demo build this is the in-memory dataset, no network. */
export function useAccounts() {
  const { client, demo } = useRuntime();
  const acct = useMemo(() => (demo ? null : clientOf(client.onUnauthorized)), [client?.onUnauthorized, demo]);
  return useQuery({
    queryKey: ["accounts"],
    queryFn: async () => {
      if (demo) {
        const { demoAccounts } = await import("./demo");
        return demoAccounts();
      }
      return acct!.list();
    },
  });
}

/** The vendors that need credentials (GET /v1/accounts/vendors). */
export function useVendors() {
  const { client, demo } = useRuntime();
  const acct = useMemo(() => (demo ? null : clientOf(client.onUnauthorized)), [client?.onUnauthorized, demo]);
  return useQuery({
    queryKey: ["accounts", "vendors"],
    queryFn: async () => {
      if (demo) {
        const { demoVendors } = await import("./demo");
        return demoVendors();
      }
      return acct!.vendors();
    },
  });
}

export function useCreateAccount() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async (payload: CreateAccount) => {
      if (demo) {
        const { demoCreateAccount } = await import("./demo");
        return demoCreateAccount(payload);
      }
      return clientOf(client.onUnauthorized).create(payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Account created");
    },
    onError: (e) => toast.error(commandFailure(e, "create_account")),
  });
}

export function usePatchAccount() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, payload }: { id: string; payload: PatchAccount }) => {
      if (demo) {
        const { demoPatchAccount } = await import("./demo");
        return demoPatchAccount(id, payload);
      }
      return clientOf(client.onUnauthorized).patch(id, payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Account saved");
    },
    onError: (e) => toast.error(commandFailure(e, "patch_account")),
  });
}

export function useDeleteAccount() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async (id: string) => {
      if (demo) {
        const { demoDeleteAccount } = await import("./demo");
        return demoDeleteAccount(id);
      }
      return clientOf(client.onUnauthorized).remove(id);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Account deleted");
    },
    onError: (e) => toast.error(commandFailure(e, "delete_account")),
  });
}

export function useRestartAccount() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async (id: string) => {
      if (demo) {
        const { demoRestartAccount } = await import("./demo");
        return demoRestartAccount(id);
      }
      return clientOf(client.onUnauthorized).restart(id);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Account restarted");
    },
    onError: (e) => toast.error(commandFailure(e, "restart_account")),
  });
}

export function useTestAccount() {
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, target }: { id: string; target: string }): Promise<TestResult> => {
      if (demo) {
        const { demoTestAccount } = await import("./demo");
        return demoTestAccount(id, target);
      }
      return clientOf(client.onUnauthorized).test(id, target);
    },
  });
}

export function useUpsertLLMEndpoint() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, name, payload }: { id: string; name: string; payload: UpsertLLMEndpoint }) => {
      if (demo) {
        const { demoUpsertLLMEndpoint } = await import("./demo");
        return demoUpsertLLMEndpoint(id, name, payload);
      }
      return clientOf(client.onUnauthorized).upsertLLMEndpoint(id, name, payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("LLM endpoint saved");
    },
    onError: (e) => toast.error(commandFailure(e, "upsert_llm_endpoint")),
  });
}

export function useDeleteLLMEndpoint() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      if (demo) {
        const { demoDeleteLLMEndpoint } = await import("./demo");
        return demoDeleteLLMEndpoint(id, name);
      }
      return clientOf(client.onUnauthorized).deleteLLMEndpoint(id, name);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("LLM endpoint removed");
    },
    onError: (e) => toast.error(commandFailure(e, "delete_llm_endpoint")),
  });
}

export function useUpsertVendorCredential() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, field, payload }: { id: string; field: string; payload: UpsertVendorCredential }) => {
      if (demo) {
        const { demoUpsertVendorCredential } = await import("./demo");
        return demoUpsertVendorCredential(id, field, payload);
      }
      return clientOf(client.onUnauthorized).upsertVendorCredential(id, field, payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Vendor credential saved");
    },
    onError: (e) => toast.error(commandFailure(e, "upsert_vendor_credential")),
  });
}

export function useDeleteVendorCredential() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, field }: { id: string; field: string }) => {
      if (demo) {
        const { demoDeleteVendorCredential } = await import("./demo");
        return demoDeleteVendorCredential(id, field);
      }
      return clientOf(client.onUnauthorized).deleteVendorCredential(id, field);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Vendor credential removed");
    },
    onError: (e) => toast.error(commandFailure(e, "delete_vendor_credential")),
  });
}

export function useUpsertCustomKey() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, name, payload }: { id: string; name: string; payload: UpsertVendorCredential }) => {
      if (demo) {
        const { demoUpsertCustomKey } = await import("./demo");
        return demoUpsertCustomKey(id, name, payload);
      }
      return clientOf(client.onUnauthorized).upsertCustomKey(id, name, payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Custom key saved");
    },
    onError: (e) => toast.error(commandFailure(e, "upsert_custom_key")),
  });
}

export function useDeleteCustomKey() {
  const qc = useQueryClient();
  const { client, demo } = useRuntime();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      if (demo) {
        const { demoDeleteCustomKey } = await import("./demo");
        return demoDeleteCustomKey(id, name);
      }
      return clientOf(client.onUnauthorized).deleteCustomKey(id, name);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounts"] });
      toast.success("Custom key removed");
    },
    onError: (e) => toast.error(commandFailure(e, "delete_custom_key")),
  });
}

function commandFailure(err: unknown, _name?: string): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export type { Account, CustomKey, TestResult, Vendor };
