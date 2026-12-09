# terminal-ui-2026 (archivio)

Alternative frontend prototype (Chart + Terminal with lightweight-charts), built on base `0bb0b99`,
before the shadcn/Base UI migration. Saved from `wip/terminale-ui-2026`.

It was not merged as code: it replaced `main.tsx`, `App.tsx` and `vite.config.ts` of the real frontend and used
dependencies `latest`. The files are `.txt` on purpose, so `tsc` and Vite don't touch them.

To reuse it: `Chart.tsx.txt` and `Terminal.tsx.txt` are the reusable pieces (lightweight-charts chart and terminal);
`runtime.ts.txt` is the Runtime client of then, now superseded by `src/lib/runtime/`.
The full branch remains in `wip/terminale-ui-2026`.
