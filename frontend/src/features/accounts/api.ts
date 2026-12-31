/** The accounts of the program: the list, and what the Settings page can do to one. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  errorText, request, type Account, type AccountChanges, type CheckResult, type EndpointInput, type listKeyVendors,
  type NewAccount,
} from "@/lib/runtime/client"
import { DEMO, useRuntime } from "@/lib/runtime/provider"
import { DEMO_ACCOUNTS, DEMO_VENDORS } from "./demo"

export type { Account }
/** A data vendor that needs a key, with the names of its keys. */
export type Vendor = ReturnType<typeof listKeyVendors>[number]

/** Calls an address under `/v1/accounts`; the demo only reads its invented accounts. */
function call<T>(method: string, parts: string[], body?: unknown, onUnauthorized?: () => void): Promise<T> {
  if (DEMO) return Promise.reject(new Error("The demo cannot change accounts"))
  const path = ["/v1/accounts", ...parts.map(encodeURIComponent)].join("/")
  const query = method === "DELETE" && parts.length === 1 ? "?confirm=true" : ""
  return request(path + query, { method, body: body === undefined ? undefined : JSON.stringify(body) }, onUnauthorized)
}

/** Every account with its state; keys show only their last four characters. */
export async function listAccounts(onUnauthorized?: () => void): Promise<Account[]> {
  return DEMO ? DEMO_ACCOUNTS : call("GET", [], undefined, onUnauthorized)
}

/** What can be done to an account. Keys only travel towards the program: no answer contains one. */
const ACTIONS = {
  create: (input: NewAccount) => call<Account>("POST", [], input),
  change: ({ id, ...changes }: AccountChanges & { id: string }) => call<Account>("PATCH", [id], changes),
  remove: ({ id }: { id: string }) => call<{ ok: boolean }>("DELETE", [id]),
  restart: ({ id }: { id: string }) => call<Account>("POST", [id, "restart"]),
  /** `target` is `broker`, `llm:<name>` or `vendor:<vendor>`. */
  test: ({ id, target }: { id: string; target: string }) => call<CheckResult>("POST", [id, "test"], { target }),
  saveEndpoint: ({ id, name, ...endpoint }: EndpointInput & { id: string; name: string }) =>
    call<Account>("PUT", [id, "llm_endpoints", name], endpoint),
  removeEndpoint: ({ id, name }: { id: string; name: string }) => call<Account>("DELETE", [id, "llm_endpoints", name]),
  saveVendorKey: ({ id, field, value }: { id: string; field: string; value: string }) =>
    call<Account>("PUT", [id, "vendor_credentials", field], { value }),
  removeVendorKey: ({ id, field }: { id: string; field: string }) =>
    call<Account>("DELETE", [id, "vendor_credentials", field]),
  saveCustomKey: ({ id, name, value }: { id: string; name: string; value: string }) =>
    call<Account>("PUT", [id, "custom_keys", name], { value }),
  removeCustomKey: ({ id, name }: { id: string; name: string }) => call<Account>("DELETE", [id, "custom_keys", name]),
}
type Actions = typeof ACTIONS

/** The accounts, read again after every change. */
export function useAccounts() {
  const { client } = useRuntime()
  return useQuery({ queryKey: ["accounts"], queryFn: () => listAccounts(client.onUnauthorized) })
}

/** The data vendors that need a key. */
export function useVendors() {
  const { client } = useRuntime()
  return useQuery({
    queryKey: ["accounts", "vendors"],
    queryFn: async (): Promise<Vendor[]> => (DEMO ? DEMO_VENDORS : call("GET", ["vendors"], undefined, client.onUnauthorized)),
  })
}

/** One action on an account, for example `useAccountAction("restart", "Account restarted")`. Errors are shown as a toast. */
export function useAccountAction<N extends keyof Actions>(name: N, success?: string) {
  const queries = useQueryClient()
  return useMutation<Awaited<ReturnType<Actions[N]>>, Error, Parameters<Actions[N]>[0]>({
    mutationFn: (input) => (ACTIONS[name] as (input: unknown) => Promise<Awaited<ReturnType<Actions[N]>>>)(input),
    onSuccess: () => {
      if (success) toast.success(success)
    },
    onError: (error) => toast.error(errorText(error)),
    onSettled: () => void queries.invalidateQueries({ queryKey: ["accounts"] }),
  })
}
