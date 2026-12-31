/** The two ways a page talks to the program: `useRead` shows data, `useCommand` changes something. */
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  CommandRefused, errorText, type CommandData, type CommandInput, type CommandName, type ReadName, type ReadQuery,
} from "./client"
import { useRuntime } from "./provider"

type ReadOptions = {
  /** False waits, for example until a ticker is chosen. */
  enabled?: boolean
  /** Seconds between two reads. Events refresh the data at once: this only covers a lost event. */
  every?: number
  /** Shows the previous answer while another period or page loads. Never for another ticker: it would show wrong data. */
  keep?: boolean
}

/**
 * The data of a read, kept up to date. `data` is undefined until the first answer; a failed refresh keeps the last one.
 * For example `useRead("orders", { ticker: "AAPL" })`.
 */
export function useRead<N extends ReadName>(name: N, query?: ReadQuery<N>, { enabled = true, every = 60, keep = false }: ReadOptions = {}) {
  const { client, target } = useRuntime()
  return useQuery({
    queryKey: [name, target.id, query ?? {}],
    queryFn: () => client.read(name, query),
    enabled,
    refetchInterval: every * 1000,
    placeholderData: keep ? keepPreviousData : undefined,
  })
}

/** Reads again what is on screen. The news list stays: it must not move while it is being read. */
export function refreshAll(queries: QueryClient): void {
  void queries.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "news_feed" })
}

type CommandOptions<N extends CommandName> = {
  /** The message shown once the command is carried out; none keeps it silent. */
  success?: string | ((data: CommandData<N>, input: CommandInput<N>) => string)
  /** False when the page shows the error itself, next to what caused it. */
  toastError?: boolean
}

/**
 * Runs a command: `mutate(input)` or `await mutateAsync(input)`, which returns its data. A refusal of the program
 * rejects with `CommandRefused`, any other failure with `RuntimeError`.
 */
export function useCommand<N extends CommandName>(name: N, { success, toastError = true }: CommandOptions<N> = {}) {
  const { client } = useRuntime()
  const queries = useQueryClient()
  return useMutation<CommandData<N>, Error, CommandInput<N>>({
    mutationFn: async (input) => {
      const answer = await client.command(name, input)
      if (!answer.ok) throw new CommandRefused(answer.reasons)
      return answer.data as CommandData<N>
    },
    onSuccess: (data, input) => {
      if (success) toast.success(typeof success === "string" ? success : success(data, input))
    },
    onError: (error) => {
      const title = error instanceof CommandRefused ? "The command was refused" : "The command failed"
      if (toastError) toast.error(title, { description: errorText(error) })
    },
    onSettled: () => refreshAll(queries),
  })
}
