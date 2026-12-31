/** Lets a page tell the shell its breadcrumbs. */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react"

export type PageCrumb = { label: string; to?: string }

type Meta = { crumbs: PageCrumb[] | null; setCrumbs: (c: PageCrumb[] | null) => void }

const Ctx = createContext<Meta | null>(null)

/** Holds the breadcrumbs of the current page. */
export function PageMetaProvider({ children }: { children: ReactNode }) {
  const [crumbs, setCrumbs] = useState<PageCrumb[] | null>(null)
  const value = useMemo(() => ({ crumbs, setCrumbs }), [crumbs])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/** The breadcrumbs and their setter; only inside `PageMetaProvider`. */
export function usePageMeta() {
  const v = useContext(Ctx)
  if (!v) throw new Error("usePageMeta outside PageMetaProvider")
  return v
}

/** A page declares where it sits (e.g. Portfolio › NVDA); without it the shell shows the section name. */
export function useCrumbs(crumbs: PageCrumb[]) {
  const { setCrumbs } = usePageMeta()
  const key = crumbs.map((c) => `${c.label}|${c.to ?? ""}`).join("/")
  useEffect(() => {
    setCrumbs(crumbs)
    return () => setCrumbs(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, setCrumbs])
}
