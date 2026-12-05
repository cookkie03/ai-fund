import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/ds/ui/empty"

/** Placeholder while the migration lands this page. */
export function AssistantPage() {
  return (
    <div className="p-6">
      <Empty><EmptyHeader><EmptyTitle>Assistant</EmptyTitle><EmptyDescription>This page is being moved to the design system.</EmptyDescription></EmptyHeader></Empty>
    </div>
  )
}
