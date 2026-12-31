/** The news page: its filters in the address, the endless list and the usage marks that change while it is open. */
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query"
import { useEffect, useMemo } from "react"
import { useSearchParams } from "react-router-dom"
import type { ReadAnswer } from "@/lib/runtime/client"
import { useRuntime } from "@/lib/runtime/provider"

export type NewsItem = ReadAnswer<"news">["items"][number]

export const SCOPES = ["all", "portfolio", "watchlist"] as const
export type NewsScope = (typeof SCOPES)[number]

/** The filters of the list, mirrored in the address. An empty text means "no filter". */
export type NewsFilters = { scope: NewsScope; ticker: string; theme: string; source_id: string; provider: string; q: string }

const FILTER_KEYS = ["ticker", "theme", "source_id", "provider", "q"] as const

/** The filters and the chosen story, read from and written to the address of the page. */
export function useNewsFilters() {
  const [params, setParams] = useSearchParams()
  const filters: NewsFilters = useMemo(
    () => ({
      scope: SCOPES.find((s) => s === params.get("scope")) ?? "all",
      ticker: (params.get("ticker") ?? "").toUpperCase(),
      theme: params.get("theme") ?? "",
      source_id: params.get("source_id") ?? "",
      provider: params.get("provider") ?? "",
      q: params.get("q") ?? "",
    }),
    [params],
  )
  const selected = Number(params.get("id")) || null

  /** Changes some parts of the address; an empty value removes its part. */
  const update = (patch: Record<string, string | null>, opts: { push?: boolean } = {}) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === "" || (k === "scope" && v === "all")) next.delete(k)
          else next.set(k, v)
        }
        return next
      },
      { replace: !opts.push },
    )

  /** Sets one filter. */
  const setFilter = (key: keyof NewsFilters, value: string) => update({ [key]: value })
  /** Removes every filter. */
  const clearFilters = () => update(Object.fromEntries([...FILTER_KEYS, "scope"].map((k) => [k, null])))
  /** Chooses the story to read. */
  const select = (id: number | null, opts: { push?: boolean } = {}) => update({ id: id === null ? null : String(id) }, opts)
  const active = FILTER_KEYS.filter((k) => filters[k]).length + (filters.scope !== "all" ? 1 : 0)
  return { filters, selected, setFilter, clearFilters, select, active }
}

/**
 * The list, page after page. It never reads itself again (its key starts with "news_feed", which the general
 * refresh skips), so what is being read does not move: new stories wait behind the "new" button.
 */
export function useNewsFeed(filters: NewsFilters) {
  const { client, target } = useRuntime()
  return useInfiniteQuery({
    queryKey: ["news_feed", target.id, filters],
    queryFn: ({ pageParam }) => client.read("news", { ...filters, before: pageParam }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_before ?? undefined,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
}

const USAGE_FIELD = { read: "reads", cited: "citations", forwarded: "forwards" } as const

/** Adds one to the usage mark of a listed story when an agent uses it, without reading the list again. */
export function useNewsUsageMarks() {
  const { onEvent } = useRuntime()
  const queries = useQueryClient()
  useEffect(
    () =>
      onEvent((event) => {
        if (event.type !== "news.used") return
        const id = Number(event.data.news_id)
        const kind = event.data.kind
        if (kind !== "read" && kind !== "cited" && kind !== "forwarded") return
        const field = USAGE_FIELD[kind]
        queries.setQueriesData<InfiniteData<ReadAnswer<"news">>>({ queryKey: ["news_feed"] }, (old) =>
          old && {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              items: page.items.map((n) => (n.id === id ? { ...n, usage: { ...n.usage, [field]: n.usage[field] + 1 } } : n)),
            })),
          },
        )
      }),
    [onEvent, queries],
  )
}
