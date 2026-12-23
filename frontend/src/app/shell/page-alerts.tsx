import { PauseIcon, PlayIcon, RefreshCwIcon } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/ds/ui/alert"
import { Button } from "@/ds/ui/button"
import { useRuntime } from "@/lib/runtime/provider"
import { useCommand } from "@/lib/runtime/hooks"

/** The two states every page shows under the top bar: trading halted and Runtime unreachable (Q25, Q26). */
export function PageAlerts() {
  const { health, connection, target } = useRuntime()
  const qc = useQueryClient()
  const resume = useCommand("resume", { success: "Trading resumed", invalidate: [["health"]] })
  const unreachable = !connection.reachable && !connection.booting
  return (
    <>
      {health?.halted && (
        <Alert variant="destructive">
          <PauseIcon />
          <AlertTitle>Trading halted</AlertTitle>
          <AlertDescription>No order reaches the broker until you resume. Agents keep analysing.</AlertDescription>
          <AlertAction><Button size="sm" variant="outline" disabled={unreachable || resume.isPending} onClick={() => resume.mutate({ confirm: true })}><PlayIcon />Resume trading</Button></AlertAction>
        </Alert>
      )}
      {unreachable && (
        <Alert variant="destructive">
          <AlertTitle>{target.stopped ? `${target.label ?? "This account"} is not running` : "Runtime unreachable"}</AlertTitle>
          <AlertDescription>Showing the last known values. Commands are paused until it answers.{target.stopped && " Restart it in Settings › Accounts, or choose another account in the sidebar."}</AlertDescription>
          <AlertAction><Button size="sm" variant="outline" onClick={() => qc.invalidateQueries()}><RefreshCwIcon />Retry now</Button></AlertAction>
        </Alert>
      )}
    </>
  )
}
