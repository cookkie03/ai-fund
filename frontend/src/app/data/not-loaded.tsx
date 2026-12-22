import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { readFailed, unavailableNote, type ReadQuery } from "@/app/data/read"

/** Takes the place of a list whose read failed: a failed read is never drawn as an empty list. */
export function NotLoaded({ what, query, className = "py-8" }: { what: string; query: ReadQuery; className?: string }) {
  const note = unavailableNote(query.data as Parameters<typeof unavailableNote>[0])
  return (
    <Empty className={className}>
      <EmptyHeader><EmptyTitle>{what} could not be loaded</EmptyTitle><EmptyDescription>{note ?? "The Runtime did not answer this read."}</EmptyDescription></EmptyHeader>
      <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>
    </Empty>
  )
}

/** Names the failed reads of a view built from several of them. Example: `reads={{ orders, proposals }}`. */
export function MissingReads({ reads }: { reads: Record<string, ReadQuery> }) {
  const failed = Object.entries(reads).filter(([, query]) => readFailed(query))
  if (failed.length === 0) return null
  return (
    <Alert>
      <AlertTitle>Some data could not be loaded</AlertTitle>
      <AlertDescription>Missing here: {failed.map(([what]) => what).join(", ")}.</AlertDescription>
      <AlertAction><Button size="sm" variant="outline" onClick={() => failed.forEach(([, query]) => void query.refetch())}>Retry</Button></AlertAction>
    </Alert>
  )
}
