import { useEffect, useMemo, useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { BellPlusIcon, ExternalLinkIcon, MessageSquareIcon, PlusIcon, RefreshCwIcon, SearchIcon, SendIcon, Trash2Icon } from "lucide-react"
import { Badge } from "@/ds/ui/badge"
import { Button } from "@/ds/ui/button"
import { Drawer, DrawerContent, DrawerTitle } from "@/ds/ui/drawer"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ds/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/ds/ui/native-select"
import { Skeleton } from "@/ds/ui/skeleton"
import { Switch } from "@/ds/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ds/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ds/ui/tabs"
import { Textarea } from "@/ds/ui/textarea"
import { Toggle } from "@/ds/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { Surface } from "@/ds/blocks/capital-dialogs"
import { AgentAvatar, resolveActor } from "@/ds/identity/agent-avatar"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import { useIsMobile } from "@/ds/hooks/use-mobile"
import { useCrumbs } from "@/app/shell/page-meta"
import { PageAlerts } from "@/app/shell/page-alerts"
import { instrumentPath } from "@/app/routes"
import { useUi } from "@/app/ui-state"
import { NotLoaded } from "@/app/data/not-loaded"
import { okData, readFailed, sourced, unavailableNote } from "@/app/data/read"
import { useBridge } from "@/features/bridge/state"
import { useCalendar, useNewsFeed, useNewsFilters, useNewsHead, useNewsItem, useNewsLive, useNewsSources } from "@/features/news/hooks"
import { IMPORTANCE_LABEL, SCOPE_LABEL, SOURCE_STATUS_LABEL, USAGE_VERB, dayKey, dayLabel, fmtClock, fmtFull, hostOf, providerLabel, safeUrl } from "@/features/news/labels"
import { useSettings } from "@/features/settings/hooks"
import type { NewsItem, NewsScope } from "@/features/news/types"
import { useCommand } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtAge, parseTs } from "@/lib/format"
import { cn } from "cn"

const SCOPES: NewsScope[] = ["all", "portfolio", "watchlist"]
const AGENTS = ["portfolio_manager", "risk_manager", "market_analyst", "technical_analyst", "fundamental_analyst", "sentiment_analyst"]

/** News (DECISIONS §18): the feed beside a reader, the week's calendar, and the sources the agents read. */
export function NewsPage() {
  useCrumbs([{ label: "News" }])
  useNewsLive()
  const [params, setParams] = useSearchParams()
  const tab = params.get("tab") ?? "feed"
  return (
    <div className="flex flex-col gap-6 p-4 md:p-6">
      <PageAlerts />
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">News</h1>
        <p className="text-sm text-muted-foreground">What the agents read, what is coming this week, and where it comes from</p>
      </div>
      <Tabs value={tab} onValueChange={(v) => setParams((p) => { const n = new URLSearchParams(p); n.set("tab", String(v)); if (v !== "feed") n.delete("id"); return n }, { replace: true })}>
        <TabsList><TabsTrigger value="feed">Feed</TabsTrigger><TabsTrigger value="calendar">Calendar</TabsTrigger><TabsTrigger value="sources">Sources</TabsTrigger></TabsList>
        <TabsContent value="feed" className="mt-4"><Feed /></TabsContent>
        <TabsContent value="calendar" className="mt-4"><Calendar /></TabsContent>
        <TabsContent value="sources" className="mt-4"><Sources /></TabsContent>
      </Tabs>
    </div>
  )
}

function Feed() {
  const mobile = useIsMobile()
  const { filters, selected, setFilter, clearFilters, select, active } = useNewsFilters()
  const feed = useNewsFeed(filters)
  const pages = feed.data?.pages ?? []
  const items = useMemo(() => pages.flatMap((p) => okData(p)?.items ?? []), [pages])
  const unavailable = pages[0] && pages[0].state !== "ok" ? unavailableNote(pages[0]) ?? "The Runtime does not expose the news feed yet." : null
  const head = useNewsHead(filters, items.length > 0)
  const newest = parseTs(items[0]?.published_ts) ?? 0
  const fresh = (okData(head.data)?.items ?? []).filter((n) => (parseTs(n.published_ts) ?? 0) > newest).length
  const sources = okData(useNewsSources().data) ?? []
  const settings = sourced(useSettings().data)
  const intervalValue = Number(settings?.sections.flatMap((s) => s.items).find((i) => i.key === "news.interval_minutes")?.value ?? 15)
  const interval = Number.isFinite(intervalValue) && intervalValue > 0 ? intervalValue : 15
  const [q, setQ] = useState(filters.q)
  useEffect(() => { const t = setTimeout(() => q !== filters.q && setFilter("q", q), 300); return () => clearTimeout(t) }, [q]) // eslint-disable-line react-hooks/exhaustive-deps
  const current = items.find((n) => n.id === selected) ?? null
  useEffect(() => { if (!mobile && selected === null && items[0]) select(items[0].id) }, [mobile, selected, items[0]?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const list = (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup value={[filters.scope]} onValueChange={(v) => v[0] && setFilter("scope", v[0])} variant="outline" size="sm" aria-label="Scope">
          {SCOPES.map((s) => <ToggleGroupItem key={s} value={s}>{SCOPE_LABEL[s]}</ToggleGroupItem>)}
        </ToggleGroup>
        <InputGroup className="w-full sm:w-56"><InputGroupAddon><SearchIcon /></InputGroupAddon><InputGroupInput value={q} placeholder="Search headlines" onChange={(e) => setQ(e.target.value)} /></InputGroup>
        <Input value={filters.ticker} placeholder="Ticker" aria-label="Ticker" className="w-24 uppercase" onChange={(e) => setFilter("ticker", e.target.value.toUpperCase())} />
        {sources.length > 0 && (
          <NativeSelect size="sm" value={filters.source_id} aria-label="Source" onChange={(e) => setFilter("source_id", e.target.value)}>
            <NativeSelectOption value="">All sources</NativeSelectOption>
            {sources.map((s) => <NativeSelectOption key={s.id} value={String(s.id)}>{s.name}</NativeSelectOption>)}
          </NativeSelect>
        )}
        {active > 0 && <Button variant="ghost" size="sm" onClick={() => { clearFilters(); setQ("") }}>Clear</Button>}
      </div>
      {fresh > 0 && <Button variant="outline" size="sm" className="self-start" onClick={() => feed.refetch()}>{fresh} new · show</Button>}
      {feed.isPending ? (
        <div className="flex flex-col gap-2">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-16" />)}</div>
      ) : unavailable ? (
        <Empty className="border py-8"><EmptyHeader><EmptyTitle>The feed is not exposed yet</EmptyTitle><EmptyDescription>{unavailable}</EmptyDescription></EmptyHeader></Empty>
      ) : readFailed(feed) ? <NotLoaded what="The news" query={feed} className="border py-8" /> : items.length === 0 ? (
        <Empty className="border py-8"><EmptyHeader><EmptyTitle>{active ? "No stories match" : "No news yet"}</EmptyTitle><EmptyDescription>{active ? "Try another filter." : `News is fetched every ${interval} minutes for your watchlist and open positions: add a symbol on Markets to widen the net.`}</EmptyDescription></EmptyHeader></Empty>
      ) : (
        <div className="flex flex-col gap-0.5">
          {items.map((n) => {
            const used = n.usage.reads + n.usage.citations + n.usage.forwards
            return (
              <button key={n.id} type="button" onClick={() => select(n.id, { push: true })} className={cn("flex flex-col gap-1 rounded-lg px-3 py-3 text-left hover:bg-muted", n.id === selected && "bg-muted")}>
                <span className="flex items-center gap-2 text-xs text-muted-foreground"><span className="truncate">{n.source}</span><ToneBadge tone="outline">{providerLabel(n.provider)}</ToneBadge><span>·</span><span className="tabular-nums">{fmtAge(parseTs(n.published_ts))}</span>{n.in_portfolio && <ToneBadge tone="secondary">Held</ToneBadge>}</span>
                <span className="text-sm font-medium">{n.headline}</span>
                {(n.tickers.length > 0 || used > 0) && (
                  <span className="flex flex-wrap items-center gap-1">
                    {n.tickers.slice(0, 5).map((t) => <Badge key={t} variant="outline">{t}</Badge>)}
                    {used > 0 && <span className="ml-auto text-xs text-muted-foreground">Used by agents · {used}</span>}
                  </span>
                )}
              </button>
            )
          })}
          {feed.hasNextPage && <Button variant="ghost" size="sm" className="mt-2 self-center" disabled={feed.isFetchingNextPage} onClick={() => feed.fetchNextPage()}>{feed.isFetchingNextPage ? "Loading…" : "Older stories"}</Button>}
        </div>
      )}
    </div>
  )

  if (mobile) {
    return (
      <>
        {list}
        <Drawer open={selected !== null} onOpenChange={(o) => !o && select(null)}>
          <DrawerContent className="max-h-[94dvh]">
            <DrawerTitle className="sr-only">Story</DrawerTitle>
            <div className="overflow-y-auto p-4">{selected !== null && <Reader id={selected} preview={current} />}</div>
          </DrawerContent>
        </Drawer>
      </>
    )
  }
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      {list}
      <div className="sticky top-0 rounded-xl border p-5">
        {selected !== null ? <Reader id={selected} preview={current} /> : <p className="py-16 text-center text-sm text-muted-foreground">Choose a story to read it here.</p>}
      </div>
    </div>
  )
}

function Reader({ id, preview }: { id: number; preview: NewsItem | null }) {
  const q = useNewsItem(id)
  const d = okData(q.data)
  const n = d ?? preview
  const ui = useUi()
  const bridge = useBridge()
  const { connection } = useRuntime()
  const [sending, setSending] = useState(false)
  if (!n) return q.isPending ? <Skeleton className="h-64" /> : readFailed(q) ? <NotLoaded what="The story" query={q} /> : <p className="text-sm text-muted-foreground">This story is no longer available.</p>
  const url = safeUrl(n.url)
  const body = d?.full_text ?? n.summary
  return (
    <article className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">{n.source} · {providerLabel(n.provider)} · {fmtFull(n.published_ts)}</span>
        <h2 className="text-xl font-semibold tracking-tight">{n.headline}</h2>
        {n.tickers.length > 0 && <div className="flex flex-wrap gap-1">{n.tickers.map((t) => <Badge key={t} variant="outline" render={<Link to={instrumentPath(t)} />}>{t}</Badge>)}</div>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => setSending(true)} disabled={!connection.reachable}><SendIcon />Send to an agent</Button>
        <Button variant="outline" size="sm" onClick={() => { bridge.seedComposer(`About "${n.headline}": `); ui.setAssistantOpen(true) }}><MessageSquareIcon />Ask the Assistant</Button>
        <Button variant="outline" size="sm" disabled title="Alert rules need the Runtime (not exposed yet)"><BellPlusIcon />Create alert</Button>
        {url && <Button variant="ghost" size="sm" nativeButton={false} render={<a href={url} target="_blank" rel="noreferrer noopener" />}><ExternalLinkIcon />{hostOf(url) ?? "Open original"}</Button>}
      </div>
      {body ? <p className="whitespace-pre-wrap text-sm leading-relaxed">{body}</p> : <p className="text-sm text-muted-foreground">Only the headline is available{url ? ": open the original to read it." : "."}</p>}
      <section className="flex flex-col gap-2 border-t pt-4">
        <h3 className="text-sm font-medium">How the agents used it</h3>
        {q.isPending ? <Skeleton className="h-10" /> : readFailed(q) ? <p className="text-sm text-muted-foreground">Its use could not be loaded.</p> : !d?.usage_detail.length ? <p className="text-sm text-muted-foreground">No agent has used it yet.</p> : (
          <div className="flex flex-col gap-2">
            {d.usage_detail.map((u, i) => (
              <div key={i} className="flex items-start gap-2 text-sm">
                <AgentAvatar actor={u.agent} size="sm" />
                <span className="flex min-w-0 flex-1 flex-col"><span><span className="font-medium">{resolveActor(u.agent).name}</span> {USAGE_VERB[u.kind]}{u.topic ? ` · ${u.topic}` : ""}</span>{u.note && <span className="text-muted-foreground">“{u.note}”</span>}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{fmtAge(parseTs(u.ts))}</span>
              </div>
            ))}
          </div>
        )}
      </section>
      <SendDialog item={n} open={sending} onOpenChange={setSending} />
    </article>
  )
}

/** Send to an agent (N4): the note reaches it like a colleague's opinion, weighed, not obeyed. */
function SendDialog({ item, open, onOpenChange }: { item: NewsItem; open: boolean; onOpenChange: (o: boolean) => void }) {
  const [to, setTo] = useState<string>("")
  const [note, setNote] = useState("")
  const send = useCommand("forward_news", { success: "Sent: the agent weighs it like a colleague's opinion", invalidate: [["news_item"]] })
  const target = to || (item.tickers[0] ? `ticker:${item.tickers[0]}` : "portfolio_manager")
  const close = () => { onOpenChange(false); setNote(""); setTo("") }
  const submit = () => send.mutate({ news_id: item.id, to: target.startsWith("ticker:") ? { ticker: target.slice(7) } : { agent: target }, note: note.trim() }, { onSuccess: close })
  return (
    <Surface open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())} title="Send to an agent" description="Your note reaches it like a colleague's opinion: weighed, not obeyed." footer={<><Button variant="outline" onClick={close}>Cancel</Button><Button onClick={submit} disabled={!note.trim() || send.isPending}>Send</Button></>}>
      <div className="flex flex-col gap-4">
        <p className="text-sm font-medium">{item.headline}</p>
        <Field>
          <FieldLabel htmlFor="send-to">To</FieldLabel>
          <NativeSelect id="send-to" value={target} onChange={(e) => setTo(e.target.value)}>
            {item.tickers.map((t) => <NativeSelectOption key={t} value={`ticker:${t}`}>{t} desk</NativeSelectOption>)}
            {AGENTS.map((a) => <NativeSelectOption key={a} value={a}>{resolveActor(a).name}</NativeSelectOption>)}
          </NativeSelect>
          {item.tickers.length > 0 && <FieldDescription>A ticker goes to its desk; without one, to the Portfolio Manager.</FieldDescription>}
        </Field>
        <Field><FieldLabel htmlFor="send-note">Your note</FieldLabel><Textarea id="send-note" rows={3} value={note} placeholder="Why it matters, in a line or two" onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Surface>
  )
}

function Calendar() {
  const q = useCalendar(7)
  const [kind, setKind] = useState("all")
  const [mine, setMine] = useState(false)
  const events = okData(q.data) ?? []
  const shown = events.filter((e) => (kind === "all" || e.kind === kind) && (!mine || e.in_portfolio || e.in_watchlist)).sort((a, b) => (parseTs(a.ts) ?? 0) - (parseTs(b.ts) ?? 0))
  const days = shown.reduce<Record<string, typeof shown>>((acc, e) => { (acc[dayKey(e.ts)] ??= []).push(e); return acc }, {})
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <ToggleGroup value={[kind]} onValueChange={(v) => v[0] && setKind(v[0])} variant="outline" size="sm">
          <ToggleGroupItem value="all">All</ToggleGroupItem><ToggleGroupItem value="earnings">Earnings</ToggleGroupItem><ToggleGroupItem value="macro">Macro</ToggleGroupItem>
        </ToggleGroup>
        <Toggle variant="outline" size="sm" pressed={mine} onPressedChange={setMine}>Portfolio and watchlist only</Toggle>
      </div>
      {q.isPending ? <Skeleton className="h-64" /> : q.data === undefined ? <NotLoaded what="The calendar" query={q} className="border py-8" /> : q.data.state !== "ok" ? (
        <Empty className="border py-8"><EmptyHeader><EmptyTitle>The calendar is not exposed yet</EmptyTitle><EmptyDescription>{unavailableNote(q.data) ?? "Earnings and macro events show here once the Runtime exposes them."}</EmptyDescription></EmptyHeader></Empty>
      ) : shown.length === 0 ? <p className="text-sm text-muted-foreground">Nothing scheduled in the next 7 days.</p> : (
        <Table>
          <TableHeader><TableRow><TableHead className="w-16">Time</TableHead><TableHead>Event</TableHead><TableHead className="w-24">Importance</TableHead><TableHead className="w-24 text-right">Expected</TableHead><TableHead className="w-24 text-right">Previous</TableHead><TableHead className="w-24 text-right">Actual</TableHead></TableRow></TableHeader>
          <TableBody>
            {Object.entries(days).flatMap(([k, list]) => [
              <TableRow key={k} className="hover:bg-transparent"><TableCell colSpan={6} className="pt-5 pb-1 text-xs font-medium text-muted-foreground">{dayLabel(list[0].ts)}</TableCell></TableRow>,
              ...list.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="text-muted-foreground tabular-nums">{fmtClock(e.ts)}</TableCell>
                  <TableCell><span className="flex items-center gap-2">{e.ticker ? <Link to={instrumentPath(e.ticker)} className="font-medium hover:underline">{e.ticker}</Link> : e.country && <span className="text-xs text-muted-foreground">{e.country}</span>}<span className="truncate">{e.title}</span>{e.in_portfolio && <ToneBadge tone="secondary">Held</ToneBadge>}</span></TableCell>
                  <TableCell>{e.importance ? <ToneBadge tone={e.importance === "high" ? "warning" : "muted"}>{IMPORTANCE_LABEL[e.importance]}</ToneBadge> : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{e.forecast ?? "—"}</TableCell>
                  <TableCell className="text-right text-muted-foreground tabular-nums">{e.previous ?? "—"}</TableCell>
                  <TableCell className="text-right font-medium tabular-nums">{e.actual ?? "—"}</TableCell>
                </TableRow>
              )),
            ])}
          </TableBody>
        </Table>
      )}
    </div>
  )
}

const SOURCE_TONE: Record<string, Tone> = { ok: "outline", error: "destructive", unavailable: "muted" }

/** Sources (N7): news sources live here, not in Settings. */
function Sources() {
  const q = useNewsSources()
  const { connection } = useRuntime()
  const sources = okData(q.data) ?? []
  const refresh = useCommand("refresh_news", { success: "Fetching now", invalidate: [["news_sources"], ["news_head"]] })
  const toggle = useCommand("set_news_source_enabled", { invalidate: [["news_sources"]] })
  const remove = useCommand("remove_news_source", { success: "Source removed", invalidate: [["news_sources"]] })
  const [adding, setAdding] = useState(false)
  const off = !connection.reachable
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={off || refresh.isPending} onClick={() => refresh.mutate({ source_id: null })}><RefreshCwIcon />Refresh all</Button>
        <Button size="sm" disabled={off} onClick={() => setAdding(true)}><PlusIcon />Add RSS feed</Button>
      </div>
      {q.isPending ? <Skeleton className="h-48" /> : q.data === undefined ? <NotLoaded what="The sources" query={q} className="border py-8" /> : q.data.state !== "ok" ? (
        <Empty className="border py-8"><EmptyHeader><EmptyTitle>Sources are not exposed yet</EmptyTitle><EmptyDescription>{unavailableNote(q.data) ?? "Providers and feeds show here once the Runtime exposes them."}</EmptyDescription></EmptyHeader></Empty>
      ) : sources.length === 0 ? <p className="text-sm text-muted-foreground">No sources yet. Add an RSS feed to start.</p> : (
        <Table>
          <TableHeader><TableRow><TableHead>Source</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Last fetch</TableHead><TableHead className="text-right">Stories · 24h</TableHead><TableHead className="text-right">Enabled</TableHead><TableHead className="w-24" /></TableRow></TableHeader>
          <TableBody>
            {sources.map((s) => (
              <TableRow key={s.id}>
                <TableCell><span className="flex flex-col"><span className="font-medium">{s.name}</span><span className="text-xs text-muted-foreground">{providerLabel(s.provider)}{s.url ? ` · ${hostOf(s.url) ?? s.url}` : ""}</span>{s.last_error && <span className="text-xs text-destructive">{s.last_error}</span>}</span></TableCell>
                <TableCell><ToneBadge tone={SOURCE_TONE[s.status] ?? "outline"}>{SOURCE_STATUS_LABEL[s.status] ?? s.status}</ToneBadge></TableCell>
                <TableCell className="text-right text-muted-foreground tabular-nums">{s.last_fetch_ts ? fmtAge(parseTs(s.last_fetch_ts)) : "—"}</TableCell>
                <TableCell className="text-right tabular-nums">{s.items_24h}</TableCell>
                <TableCell className="text-right"><Switch checked={s.enabled} disabled={off} aria-label={`Enable ${s.name}`} onCheckedChange={(v) => toggle.mutate({ source_id: s.id, enabled: v })} /></TableCell>
                <TableCell className="text-right">
                  <span className="flex justify-end gap-1">
                    <Button variant="ghost" size="icon-sm" aria-label={`Refresh ${s.name}`} title="Refresh now" disabled={off || !s.enabled} onClick={() => refresh.mutate({ source_id: s.id })}><RefreshCwIcon /></Button>
                    {s.provider === "rss" && <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} title="Remove" disabled={off} onClick={() => remove.mutate({ source_id: s.id })}><Trash2Icon /></Button>}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <AddFeedDialog open={adding} onOpenChange={setAdding} />
    </div>
  )
}

function AddFeedDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [name, setName] = useState("")
  const [url, setUrl] = useState("")
  const add = useCommand("add_news_source", { success: "Feed added: the first fetch starts now", invalidate: [["news_sources"]] })
  const ok = !!name.trim() && /^https?:\/\/\S+$/i.test(url.trim())
  const close = () => { onOpenChange(false); setName(""); setUrl("") }
  return (
    <Surface open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())} title="Add an RSS feed" description="Its stories join the feed the agents read." footer={<><Button variant="outline" onClick={close}>Cancel</Button><Button disabled={!ok || add.isPending} onClick={() => add.mutate({ provider: "rss", name: name.trim(), url: url.trim() }, { onSuccess: close })}>Add feed</Button></>}>
      <div className="flex flex-col gap-4">
        <Field><FieldLabel htmlFor="feed-name">Name</FieldLabel><Input id="feed-name" value={name} placeholder="Reuters · Markets" onChange={(e) => setName(e.target.value)} /></Field>
        <Field><FieldLabel htmlFor="feed-url">Feed URL</FieldLabel><Input id="feed-url" value={url} placeholder="https://…/rss" onChange={(e) => setUrl(e.target.value)} /></Field>
      </div>
    </Surface>
  )
}
