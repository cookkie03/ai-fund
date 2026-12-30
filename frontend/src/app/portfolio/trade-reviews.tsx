import { useState, type ReactNode } from "react"
import { Button } from "@/ds/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/ds/ui/field"
import { Input } from "@/ds/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/ds/ui/sheet"
import { Skeleton } from "@/ds/ui/skeleton"
import { Textarea } from "@/ds/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/ds/ui/toggle-group"
import { AgentAvatar } from "@/ds/identity/agent-avatar"
import { Delta } from "@/ds/identity/delta"
import { ToneBadge, type Tone } from "@/ds/identity/status-badge"
import type { CommandInput, ReadAnswer } from "@/lib/runtime/client"
import { useCommand, useRead } from "@/lib/runtime/hooks"
import { useRuntime } from "@/lib/runtime/provider"
import { fmtPrice, fmtWhen } from "@/lib/format"
import { NotLoaded, readFailed } from "@/app/data/not-loaded"
import { EXIT } from "@/app/timeline/events"

type TradeReviews = NonNullable<ReadAnswer<"trade_reviews">>
type TradeReview = TradeReviews["reviews"][number]
type DecisionQuality = CommandInput<"review_trade">["decision_quality"]

const QUALITY: Record<TradeReview["decision_quality"], { label: string; tone: Tone }> = {
  good: { label: "Good decision", tone: "success" },
  mixed: { label: "Mixed decision", tone: "warning" },
  poor: { label: "Poor decision", tone: "destructive" },
  not_assessable: { label: "Not assessable", tone: "muted" },
}
const LESSON_LIMIT = 300

/** One closed trade: the facts, why it was opened, the agent's review and, kept apart, the user's own (#25). */
export function TradeReviewsSheet({ trade, onClose }: { trade: { id: number; ticker: string } | null; onClose: () => void }) {
  const q = useRead("trade_reviews", { trade_id: trade?.id }, { enabled: trade !== null })
  const detail = q.data
  return (
    <Sheet open={trade !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{trade?.ticker} · trade #{trade?.id}</SheetTitle>
          <SheetDescription>A good decision can lose money and a poor one can earn it: the result and the decision are judged apart.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-6 px-4 pb-6">
          {detail ? <Detail key={detail.trade_id} detail={detail} /> : readFailed(q) ? <NotLoaded what="The reviews" query={q} /> : <Skeleton className="h-64" />}
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** The facts of the trade, the reasons it was opened and both reviews. */
function Detail({ detail }: { detail: TradeReviews }) {
  const byAgent = detail.reviews.filter((r) => r.author.startsWith("ticker:"))
  const mine = detail.reviews.filter((r) => r.author === "luca")
  const facts: [string, ReactNode][] = [
    ["Result", typeof detail.pnl === "number" ? <Delta value={detail.pnl} kind="amount" /> : "Not recorded"],
    ["Times the initial risk", typeof detail.multiple_of_initial_risk === "number" ? detail.multiple_of_initial_risk : "Not recorded"],
    ["Entry → exit", `${price(detail.entry_price)} → ${price(detail.exit_price)}`],
    ["Exit", detail.exit_reason ? EXIT[detail.exit_reason] ?? detail.exit_reason : "Not recorded"],
    ["Held for", `${detail.days} days`],
    ["Closed", fmtWhen(detail.closed_ts)],
  ]
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums">{facts.map(([k, v]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className="font-medium">{v}</dd></div>)}</dl>
      <Block title="Why it was opened">
        <p className="text-sm"><span className="text-muted-foreground">Agent: </span>{detail.agent_reason ?? "not recorded"}</p>
        <p className="text-sm"><span className="text-muted-foreground">Portfolio Manager: </span>{detail.portfolio_manager_reason ?? "not recorded"}</p>
      </Block>
      <Block title="The agent's review">
        {byAgent.length > 0 ? <Reviews reviews={byAgent} /> : <p className="text-sm text-muted-foreground">{detail.agent_review_expected ? "Not written yet. The agent is asked again until it answers." : "None: this trade was closed before the agents wrote reviews."}</p>}
      </Block>
      <Block title="Your review">
        <OwnReview tradeId={detail.trade_id} reviews={mine} />
      </Block>
    </>
  )
}

/** A price of the trade; one that was not saved reads "unknown". */
const price = (p: number | "unknown" | null) => (typeof p === "number" ? `$${fmtPrice(p)}` : "not recorded")

/** One titled part of the sheet. */
const Block = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-2 border-t pt-4"><h3 className="text-sm font-medium">{title}</h3>{children}</section>
)

/** The current review of one author, with the earlier versions one click away. */
function Reviews({ reviews }: { reviews: TradeReview[] }) {
  const [all, setAll] = useState(false)
  const shown = all ? reviews : reviews.slice(0, 1)
  return (
    <>
      {shown.map((r) => (
        <article key={r.version} className="flex flex-col gap-1.5 text-sm">
          <span className="flex flex-wrap items-center gap-2"><AgentAvatar actor={r.author} size="sm" /><ToneBadge tone={QUALITY[r.decision_quality].tone}>{QUALITY[r.decision_quality].label}</ToneBadge><span className="text-xs text-muted-foreground">{reviews.length > 1 ? `Version ${r.version} · ` : ""}{fmtWhen(r.ts)}</span></span>
          <p className="whitespace-pre-wrap">{r.reasoning}</p>
          {r.lesson && <p><span className="text-muted-foreground">Lesson: </span>{r.lesson}</p>}
        </article>
      ))}
      {reviews.length > 1 && <Button variant="ghost" size="xs" className="self-start" onClick={() => setAll(!all)}>{all ? "Hide the earlier versions" : `Show the earlier versions (${reviews.length - 1})`}</Button>}
    </>
  )
}

/** Your review of the trade: shown, or written and corrected. */
function OwnReview({ tradeId, reviews }: { tradeId: number; reviews: TradeReview[] }) {
  const { connection } = useRuntime()
  const save = useCommand("review_trade", { success: "Review saved" })
  const [writing, setWriting] = useState(false)
  const [choice, setChoice] = useState<DecisionQuality | null>(null)
  const [reasoning, setReasoning] = useState("")
  const [lesson, setLesson] = useState("")
  const current = reviews[0]

  /** Opens the form with what is already written. */
  const start = () => {
    setChoice(current && current.decision_quality !== "not_assessable" ? current.decision_quality : null)
    setReasoning(current?.reasoning ?? "")
    setLesson(current?.lesson ?? "")
    setWriting(true)
  }
  /** Saves the review and closes the form. */
  const submit = () => {
    if (!choice) return
    save.mutate({ trade_id: tradeId, decision_quality: choice, reasoning: reasoning.trim(), lesson: lesson.trim() || null }, { onSuccess: () => setWriting(false) })
  }

  if (!writing)
    return (
      <>
        {current ? <Reviews reviews={reviews} /> : <p className="text-sm text-muted-foreground">Optional: nothing waits for it, and it does not change the agent's review. The agents read it as your opinion at the next analysis of this instrument.</p>}
        <Button variant="outline" size="sm" className="self-start" onClick={start}>{current ? "Correct it" : "Write a review"}</Button>
      </>
    )
  return (
    <div className="flex flex-col gap-4">
      <Field>
        <FieldLabel>How was the decision, with what was known then?</FieldLabel>
        <ToggleGroup value={choice ? [choice] : []} onValueChange={(v) => v[0] && setChoice(v[0] as DecisionQuality)} variant="outline" size="sm">
          <ToggleGroupItem value="good">Good</ToggleGroupItem><ToggleGroupItem value="mixed">Mixed</ToggleGroupItem><ToggleGroupItem value="poor">Poor</ToggleGroupItem>
        </ToggleGroup>
      </Field>
      <Field><FieldLabel htmlFor="review-why">Why</FieldLabel><Textarea id="review-why" rows={4} maxLength={5000} value={reasoning} onChange={(e) => setReasoning(e.target.value)} /></Field>
      <Field>
        <FieldLabel htmlFor="review-lesson">Lesson (optional)</FieldLabel>
        <Input id="review-lesson" maxLength={LESSON_LIMIT} value={lesson} onChange={(e) => setLesson(e.target.value)} />
        <FieldDescription>One sentence, at most {LESSON_LIMIT} characters.{current ? " The earlier version stays readable." : ""}</FieldDescription>
      </Field>
      <div className="flex gap-2">
        <Button size="sm" disabled={!choice || !reasoning.trim() || save.isPending || !connection.reachable} onClick={submit}>Save review</Button>
        <Button size="sm" variant="ghost" onClick={() => setWriting(false)}>Cancel</Button>
      </div>
    </div>
  )
}
