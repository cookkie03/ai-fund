/** What a page shows when a read failed: never an empty list, which would say "there is nothing". */
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"
import { errorText } from "@/lib/runtime/client"

/** The parts of a `useRead` result needed to tell a failed read from an empty one. */
export type ReadState = { isPending: boolean; data: unknown; error: Error | null; refetch: () => unknown }

/** True when a read ended without data. A failed refresh keeps the last data, so it does not count. */
export const readFailed = ({ isPending, data }: ReadState): boolean => !isPending && data === undefined

/** Takes the place of a list whose read failed. */
export function NotLoaded({ what, query, className = "py-8" }: { what: string; query: ReadState; className?: string }) {
  return (
    <Empty className={className}>
      <EmptyHeader><EmptyTitle>{what} could not be loaded</EmptyTitle><EmptyDescription>{query.error ? errorText(query.error) : "The program did not answer."}</EmptyDescription></EmptyHeader>
      <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>
    </Empty>
  )
}

/** Names the failed reads of a view built from several of them. Example: `reads={{ orders, proposals }}`. */
export function MissingReads({ reads }: { reads: Record<string, ReadState> }) {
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
