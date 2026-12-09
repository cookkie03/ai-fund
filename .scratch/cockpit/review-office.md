# Office: finish review, critique, audit

> ⚠️ DEGRADED: single-context (subagent models unavailable). Sonnet and Haiku answered `model_not_found`; Opus/Fable are excluded by rule. Review, critique and audit were done in the same context as the build, on Playwright captures 1440×900 and 390×844 (synthetic Runtime 8767, Vite 5175 real and 5176 with fixture).

## Finish review
Layout: **ship after 2 material fixes (applied)**.
- Persistence: Legend world holds on all surfaces: tiles on desk, no borders, radii at 4 tokens, author colors only on author's marks, green/red never used for status.
- Fidelity to brief: overview, three-column agent view, mobile list + tabs, `say`/`enqueue_task`, costs and tokens, honest states. All present.
- Ceiling: Office's own mark is the status dot that breathes in the agent's color and the tool blocks that expand in place; enough for an Operate surface.
- Material fixes: (1) conversation with few messages floated at top leaving empty space above composer → anchored at bottom like every chat; (2) hairline between Agents and Chat in side list (against "no divider") → spacing.
- Keep: StatusMark, seat tile, ToolBlock with payload and compaction note, SourceNote, inline refusal.

## Critique (Nielsen, 0–4)
| Heuristic | Score | Note |
|---|---|---|
| Visibility of system status | 3 | Agent status, "Live/Stopped/Connecting…", in-progress tools at top. Without SSE heartbeat stays "Connecting…". |
| Match between system and real world | 4 | Office/Slack metaphor, natural English, "With Luca" and `#TICKER`. |
| User control and freedom | 3 | Hideable panels, Esc closes popover; no undo for `say` (Runtime doesn't provide it). |
| Consistency and standards | 4 | Same tiles, marks, shortcuts and toggles as Terminal. |
| Error prevention | 3 | Ticker validated, Send disabled when empty, task with explicit agent. |
| Recognition rather than recall | 4 | Chat with last line and time, ticker always visible next to agent. |
| Flexibility and efficiency of use | 3 | Send to send, arrows in radiogroup, deep link `?chat=`. Missing shortcut to change agent. |
| Aesthetic and minimalist design | 3 | In derived mode missing fields disappear instead of saying n/d. Seat tiles have some air at bottom. |
| Help users recognize, diagnose, and recover from errors | 4 | Runtime refusal verbatim where it originates; failed reads with the message. |
| Help and documentation | 3 | Source notes and empty states explain what's missing and which endpoint will bring it. |
| **Total** | **34/40** | |

Assessment B (Impeccable detector on source): `[]`.
Residual priorities: P2 SSE heartbeat (Runtime/shell); P3 shortcut to next agent; P3 adaptive seat tile height when work line missing.
Questions skipped: session started by another session, Luca's decisions already fixed in brief.

## Audit (0–4)
| Dimension | Score | Notes |
|---|---|---|
| Accessibility | 3 | Landmarks (`nav`, `section` with aria-label), `aria-current`, `aria-expanded`, radiogroup with arrows and roving tabIndex, `aria-live` on chat, focus ring. Compact status dot has `role="img"` + label. To verify with real screen reader. |
| Performance | 3 | Lazy page; 1 s clock only on in-progress tools (otherwise 60 s); 30 s refetch; query invalidation per event. Chat reads up to 500 messages without virtualization. |
| Responsive | 4 | 390 without horizontal scroll; list, chat selector, Chat/Tool tabs; 32 px target on coarse pointer. |
| Theming/tokens | 4 | Legend tokens only, no raw new radius or color; errors in `down` like rest of shell. |
| Anti-pattern | 4 | No gradient, glass, nested cards, fake numbers; fixtures only in dev. |
| **Total** | **18/20** | |

P0: none. P1: none. P2: virtualize chat if it exceeds a few hundred messages; SSE heartbeat. P3: screen reader test; next agent shortcut.
