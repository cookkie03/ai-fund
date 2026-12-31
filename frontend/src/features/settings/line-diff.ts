/** The lines removed and added between two texts, to review a new prompt before saving it. */
export type DiffLine = { op: "eq" | "add" | "del"; text: string }

/** Compares two texts line by line, keeping the longest common run of lines. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n")
  const b = after.split("\n")
  // Trim the common head and tail so long prompts with a local edit stay cheap.
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const am = a.slice(head, a.length - tail)
  const bm = b.slice(head, b.length - tail)
  const n = am.length
  const m = bm.length
  const out: DiffLine[] = a.slice(0, head).map((text) => ({ op: "eq", text }))
  if (n * m > 4_000_000) {
    // Pathological size: show it as a replacement rather than freezing the tab.
    out.push(...am.map((text) => ({ op: "del" as const, text })), ...bm.map((text) => ({ op: "add" as const, text })))
  } else {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        out.push({ op: "eq", text: am[i] })
        i++
        j++
      } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "del", text: am[i++] })
      else out.push({ op: "add", text: bm[j++] })
    }
    while (i < n) out.push({ op: "del", text: am[i++] })
    while (j < m) out.push({ op: "add", text: bm[j++] })
  }
  out.push(...a.slice(a.length - tail).map((text) => ({ op: "eq" as const, text })))
  return out
}
