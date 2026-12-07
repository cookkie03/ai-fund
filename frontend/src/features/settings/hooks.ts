import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { toast } from "sonner";
import { RuntimeError } from "@/lib/runtime/client";
import { useRuntime } from "@/lib/runtime/provider";
import type { UpdateRiskGateRulesPayload } from "./api";
import {
  fetchAgentConfigs,
  fetchAlerts,
  fetchBackups,
  fetchExtractors,
  fetchPrompt,
  fetchPromptHistory,
  fetchRiskGateHistory,
  fetchRiskGateRules,
  fetchRuntimeHealth,
  fetchSecrets,
  fetchSettings,
  fetchSettingsHistory,
  updateRiskGateRules,
} from "./api";

// Query keys start with ["cfg", kind] so the SSE invalidation map (lib/runtime/provider.tsx) can target them.
// The secrets read holds only status fields; key values never enter any query or mutation.

export function useSettings() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "settings", target.id], queryFn: () => fetchSettings(client), refetchInterval: 120_000 });
}

export function useSettingsHistory() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "settings", target.id, "history"], queryFn: () => fetchSettingsHistory(client), refetchInterval: 300_000 });
}

export function useAgentConfigs() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "agents", target.id], queryFn: () => fetchAgentConfigs(client), refetchInterval: 60_000 });
}

export function usePrompt(agent: string | null) {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "prompt", target.id, agent], queryFn: () => fetchPrompt(client, agent!), enabled: !!agent, staleTime: 30_000 });
}

export function usePromptHistory(agent: string | null) {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "prompt", target.id, agent, "history"], queryFn: () => fetchPromptHistory(client, agent!), enabled: !!agent });
}

export function useSecrets() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "secrets", target.id], queryFn: () => fetchSecrets(client), refetchInterval: 120_000 });
}

export function useRuntimeHealth() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "health", target.id], queryFn: () => fetchRuntimeHealth(client), refetchInterval: 30_000 });
}

export function useBackups() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "backups", target.id], queryFn: () => fetchBackups(client), refetchInterval: 300_000 });
}

export function useExtractors() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "extractors", target.id], queryFn: () => fetchExtractors(client), refetchInterval: 60_000 });
}

export function useAlerts() {
  const { client, target } = useRuntime();
  return useQuery({ queryKey: ["cfg", "alerts", target.id], queryFn: () => fetchAlerts(client), refetchInterval: 60_000 });
}

/** Refetch Configurazioni reads after a command; the SSE events do the same when the backend emits them. */
export function useRefreshCfg() {
  const qc = useQueryClient();
  return useCallback((...kinds: string[]) => {
    for (const k of kinds) qc.invalidateQueries({ queryKey: ["cfg", k] });
  }, [qc]);
}

export function useRiskGateRules() {
  const { client, target } = useRuntime();
  return useQuery({
    queryKey: ["cfg", "riskGateRules", target.id],
    queryFn: () => fetchRiskGateRules(client),
    refetchInterval: 120_000,
  });
}

export function useRiskGateHistory() {
  const { client, target } = useRuntime();
  return useQuery({
    queryKey: ["cfg", "riskGateRules", target.id, "history"],
    queryFn: () => fetchRiskGateHistory(client),
    refetchInterval: 300_000,
  });
}

export function useUpdateRiskGateRules() {
  const qc = useQueryClient();
  const { client } = useRuntime();
  return useMutation({
    mutationFn: (p: UpdateRiskGateRulesPayload) => updateRiskGateRules(client, p),
    onSuccess: (res) => {
      if (res.ok) toast.success("Risk gate aggiornato", { description: "Applica alla prossima valutazione di ogni ordine." });
      else toast.error("Il Runtime ha rifiutato il risch gate", { description: res.reasons.join(" · ") || "Nessun motivo fornito" });
      for (const key of ["cfg", "pf", "portfolio", "orders"]) qc.invalidateQueries({ queryKey: [key] });
    },
    onError: (err) => toast.error("Risk gate non salvato", { description: commandErrorText(err) }),
  });
}

function commandErrorText(err: unknown): string {
  if (err instanceof RuntimeError && err.unreachable) return "Runtime unreachable: the command was not sent.";
  return err instanceof Error ? err.message : String(err);
}
