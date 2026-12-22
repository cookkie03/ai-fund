import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { resolveActor } from "@/ds/identity/agent-avatar"
import { agentPath } from "@/app/routes"
import type { Member } from "@/app/agents/team"
import { cn } from "cn"

/**
 * The office as a place (#36): one room seen from above at an angle, one workstation per agent. It shows only the
 * stored state of each agent: a lit screen works, an amber lamp waits, an empty chair is idle.
 * Coordinates are in metres on the floor: x runs down to the right, y down to the left, z up.
 */
const METRE = 34
/** Space for one workstation, with room in front of it for its name. */
const CELL_WIDTH = 3.7
const CELL_DEPTH = 4.3
const WALL = 3
const CORE_ORDER = ["portfolio_manager", "market_analyst", "technical_analyst", "fundamental_analyst", "sentiment_analyst", "risk_analyst"]

/** Daylight in the light theme, evening in the dark one. The scene has its own colours, apart from the operational views. */
const PALETTE = cn(
  "[--floor:oklch(0.89_0.035_75)] [--plank:oklch(0.84_0.04_72)] [--wall:oklch(0.955_0.014_85)] [--wood:oklch(0.76_0.075_62)] [--rug:oklch(0.74_0.055_200)]",
  "[--sky:oklch(0.89_0.055_230)] [--metal:oklch(0.62_0.012_250)] [--off:oklch(0.34_0.015_250)] [--lit:oklch(0.93_0.09_190)] [--leaf:oklch(0.62_0.11_150)] [--skin:oklch(0.8_0.05_60)] [--ink:oklch(0.27_0.02_60)] [--plate:oklch(1_0_0)]",
  "dark:[--floor:oklch(0.37_0.03_65)] dark:[--plank:oklch(0.33_0.03_65)] dark:[--wall:oklch(0.31_0.022_270)] dark:[--wood:oklch(0.47_0.06_58)] dark:[--rug:oklch(0.38_0.05_215)]",
  "dark:[--sky:oklch(0.25_0.07_268)] dark:[--metal:oklch(0.47_0.012_250)] dark:[--off:oklch(0.2_0.012_250)] dark:[--lit:oklch(0.88_0.12_190)] dark:[--leaf:oklch(0.46_0.09_150)] dark:[--skin:oklch(0.68_0.05_60)] dark:[--ink:oklch(0.96_0.01_80)] dark:[--plate:oklch(0.24_0.015_270)]",
)

type Point = [x: number, y: number]
const project = (x: number, y: number, z = 0): Point => [(x - y) * 0.866 * METRE, (x + y) * 0.5 * METRE - z * METRE]
const polygon = (...points: Point[]) => points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")
const darker = (colour: string, share: number) => `color-mix(in oklch, ${colour}, black ${share}%)`

/** A box standing on the floor (or at `z`), with its three visible faces. */
function Box({ x, y, z = 0, w, d, h, fill }: { x: number; y: number; z?: number; w: number; d: number; h: number; fill: string }) {
  const top = z + h
  return (
    <>
      <polygon points={polygon(project(x, y + d, z), project(x + w, y + d, z), project(x + w, y + d, top), project(x, y + d, top))} fill={darker(fill, 12)} />
      <polygon points={polygon(project(x + w, y, z), project(x + w, y + d, z), project(x + w, y + d, top), project(x + w, y, top))} fill={darker(fill, 24)} />
      <polygon points={polygon(project(x, y, top), project(x + w, y, top), project(x + w, y + d, top), project(x, y + d, top))} fill={fill} />
    </>
  )
}

/** A flat rectangle that faces the desk's user, such as a screen: it lies in the plane of a fixed y. */
function Upright({ x, y, z, w, h, fill, className }: { x: number; y: number; z: number; w: number; h: number; fill: string; className?: string }) {
  return <polygon className={className} points={polygon(project(x, y, z), project(x + w, y, z), project(x + w, y, z + h), project(x, y, z + h))} fill={fill} />
}

/** What stands on the desk tells the role at a glance. */
function RoleObject({ agent, x, y }: { agent: string; x: number; y: number }) {
  const [cx, cy] = project(x + 0.2, y + 0.35, 0.75)
  if (agent === "market_analyst")
    return (
      <g>
        <ellipse cx={cx} cy={cy} rx={6} ry={3} fill="var(--metal)" />
        <circle cx={cx} cy={cy - 11} r={9} fill="oklch(0.66 0.1 235)" />
        <path d={`M ${cx - 6} ${cy - 15} q 5 -3 7 1 q -1 5 -6 4 z M ${cx + 1} ${cy - 8} q 5 -1 5 2 q -3 4 -5 1 z`} fill="var(--leaf)" />
      </g>
    )
  if (agent === "fundamental_analyst")
    return (
      <>
        <Box x={x + 0.05} y={y + 0.2} z={0.75} w={0.42} d={0.3} h={0.1} fill="oklch(0.55 0.13 25)" />
        <Box x={x + 0.08} y={y + 0.22} z={0.85} w={0.38} d={0.28} h={0.1} fill="oklch(0.58 0.1 255)" />
        <Box x={x + 0.05} y={y + 0.2} z={0.95} w={0.4} d={0.3} h={0.08} fill="oklch(0.72 0.12 85)" />
      </>
    )
  if (agent === "sentiment_analyst") return <Box x={x + 0.02} y={y + 0.2} z={0.75} w={0.45} d={0.5} h={0.04} fill="oklch(0.95 0.01 90)" />
  if (agent === "risk_analyst") return <Box x={x + 0.15} y={y + 0.3} z={0.75} w={0.18} d={0.18} h={0.42} fill="oklch(0.58 0.19 27)" />
  if (agent === "technical_analyst")
    return (
      <>
        <Upright x={x + 0.02} y={y + 0.4} z={0.75} w={0.5} h={0.5} fill="oklch(0.96 0.01 90)" />
        <polyline points={polygon(project(x + 0.08, y + 0.4, 0.85), project(x + 0.2, y + 0.4, 1), project(x + 0.3, y + 0.4, 0.93), project(x + 0.45, y + 0.4, 1.17))} fill="none" stroke="oklch(0.55 0.14 150)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      </>
    )
  if (agent === "portfolio_manager") return <Plant x={x + 0.2} y={y + 0.3} z={0.75} size={0.5} />
  return null
}

function Plant({ x, y, z = 0, size = 1 }: { x: number; y: number; z?: number; size?: number }) {
  const [cx, cy] = project(x, y, z)
  const s = size * METRE
  return (
    <g>
      <path d={`M ${cx - s * 0.26} ${cy - s * 0.42} L ${cx + s * 0.26} ${cy - s * 0.42} L ${cx + s * 0.18} ${cy} L ${cx - s * 0.18} ${cy} Z`} fill="oklch(0.62 0.09 45)" />
      {[-52, -20, 14, 46].map((angle, i) => <ellipse key={angle} cx={cx} cy={cy - s * 0.95} rx={s * 0.15} ry={s * 0.58} transform={`rotate(${angle} ${cx} ${cy - s * 0.42})`} fill={i % 2 ? darker("var(--leaf)", 14) : "var(--leaf)"} />)}
    </g>
  )
}

/** Clothes differ from one agent to the next, and stay the same between visits. */
const clothes = (name: string) => `oklch(0.58 0.09 ${[...name].reduce((sum, letter) => sum + letter.charCodeAt(0) * 37, 0) % 360})`

function Person({ x, y, colour }: { x: number; y: number; colour: string }) {
  const [cx, cy] = project(x, y, 0.5)
  return (
    <g>
      <path d={`M ${cx - 11} ${cy + 3} Q ${cx - 13} ${cy - 21} ${cx} ${cy - 22} Q ${cx + 13} ${cy - 21} ${cx + 11} ${cy + 3} Q ${cx} ${cy + 9} ${cx - 11} ${cy + 3} Z`} fill={colour} />
      <rect x={cx - 3} y={cy - 27} width={6} height={7} fill={darker("var(--skin)", 12)} />
      <circle cx={cx} cy={cy - 33} r={9} fill="var(--skin)" />
      <path d={`M ${cx - 9.5} ${cy - 31} a 9.5 10 0 1 1 19 0 q -9.5 5 -19 0 z`} fill="oklch(0.36 0.04 50)" />
    </g>
  )
}

function Chair({ x, y }: { x: number; y: number }) {
  return (
    <>
      <Box x={x + 0.22} y={y + 0.22} w={0.1} d={0.1} h={0.42} fill="var(--metal)" />
      <Box x={x} y={y} z={0.42} w={0.55} d={0.55} h={0.08} fill="var(--metal)" />
    </>
  )
}

const STATE = { working: "Working", waiting: "Waiting", idle: "Idle" } as const

function Workstation({ member, x, y }: { member: Member; x: number; y: number }) {
  const { status } = member
  const lead = member.name === "portfolio_manager"
  const width = lead ? 2.3 : 1.8
  const state = status ? STATE[status] : "State not available"
  const [lampX, lampY] = project(x + width - 0.2, y + 0.3, 0.75)
  return (
    <Link to={agentPath(member.name)} aria-label={`${labelOf(member)}: ${member.now ?? state}`} className={cn("group outline-none", !status && "opacity-40")}>
      <title>{`${labelOf(member)} · ${member.now ?? state}`}</title>
      {lead && <polygon points={polygon(project(x - 0.4, y - 0.4), project(x + 2.7, y - 0.4), project(x + 2.7, y + 2.3), project(x - 0.4, y + 2.3))} fill="var(--rug)" />}
      <polygon points={polygon(project(x - 0.15, y - 0.1), project(x + width + 0.2, y - 0.1), project(x + width + 0.2, y + 1.9), project(x - 0.15, y + 1.9))} className="fill-[var(--ink)] opacity-0 transition-opacity group-hover:opacity-10 group-focus-visible:opacity-20" />
      {[[0.05, 0.05], [width - 0.13, 0.05], [0.05, 0.77], [width - 0.13, 0.77]].map(([dx, dy]) => <Box key={`${dx} ${dy}`} x={x + dx} y={y + dy} w={0.08} d={0.08} h={0.68} fill="var(--metal)" />)}
      <Box x={x} y={y} z={0.68} w={width} d={0.9} h={0.07} fill="var(--wood)" />
      <Box x={x + width / 2 - 0.08} y={y + 0.22} z={0.75} w={0.16} d={0.1} h={0.2} fill="var(--metal)" />
      <Box x={x + width / 2 - 0.55} y={y + 0.22} z={0.92} w={1.1} d={0.06} h={0.68} fill="var(--metal)" />
      <Upright x={x + width / 2 - 0.5} y={y + 0.28} z={0.97} w={1} h={0.58} fill="var(--off)" />
      {status === "working" && (
        <g className="ds-breathe">
          <Upright x={x + width / 2 - 0.5} y={y + 0.28} z={0.97} w={1} h={0.58} fill="var(--lit)" />
          <polygon points={polygon(project(x + width / 2 - 0.45, y + 0.35, 0.755), project(x + width / 2 + 0.45, y + 0.35, 0.755), project(x + width / 2 + 0.6, y + 0.88, 0.755), project(x + width / 2 - 0.6, y + 0.88, 0.755))} fill="var(--lit)" opacity={0.3} />
        </g>
      )}
      <RoleObject agent={member.name} x={x} y={y} />
      <path d={`M ${lampX} ${lampY} v -13 l -7 -5`} fill="none" stroke="var(--metal)" strokeWidth={2} />
      <circle cx={lampX - 8} cy={lampY - 18} r={4.5} fill={status === "waiting" ? "oklch(0.8 0.16 75)" : "var(--off)"} />
      {status === "waiting" && <circle cx={lampX - 8} cy={lampY - 18} r={12} fill="oklch(0.8 0.16 75)" opacity={0.25} />}
      <Chair x={x + width / 2 - 0.25} y={y + 1.15} />
      {(status === "working" || status === "waiting") && <Person x={x + width / 2} y={y + 1.4} colour={clothes(member.name)} />}
      <Box x={x + width / 2 - 0.25} y={y + 1.68} z={0.5} w={0.55} d={0.06} h={0.42} fill="var(--metal)" />
    </Link>
  )
}

const labelOf = (m: Member) => (m.ticker ? `${m.ticker} desk` : resolveActor(m.name).name)

/** Names are drawn after every desk, so that no desk hides them. */
function NamePlate({ member, x, y }: { member: Member; x: number; y: number }) {
  const [cx, cy] = project(x + 1.45, y + 2.05)
  const name = labelOf(member)
  const width = name.length * 6.6 + 16
  return (
    <g className="pointer-events-none">
      <rect x={cx - width / 2} y={cy - 10} width={width} height={20} rx={10} fill="var(--plate)" opacity={0.92} />
      <text x={cx} y={cy + 4} textAnchor="middle" fontSize={12} fontWeight={500} fill="var(--ink)">{name}</text>
    </g>
  )
}

/** The two back walls, with windows, and what furnishes the room. */
function Room({ width, depth }: { width: number; depth: number }) {
  const windowsX = Array.from({ length: Math.floor((width - 1) / 3.2) }, (_, i) => 0.9 + i * 3.2)
  const windowsY = Array.from({ length: Math.floor((depth - 1) / 3.2) }, (_, i) => 0.9 + i * 3.2)
  const pane = (corners: Point[], key: string): ReactNode => <polygon key={key} points={polygon(...corners)} fill="var(--sky)" stroke="var(--plate)" strokeWidth={4} strokeLinejoin="round" />
  return (
    <g>
      <polygon points={polygon(project(0, 0), project(width, 0), project(width, depth), project(0, depth))} fill="var(--floor)" />
      {Array.from({ length: Math.ceil(depth) - 1 }, (_, i) => {
        const [[x1, y1], [x2, y2]] = [project(0, i + 1), project(width, i + 1)]
        return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--plank)" strokeWidth={1.5} />
      })}
      <polygon points={polygon(project(0, 0), project(width, 0), project(width, 0, WALL), project(0, 0, WALL))} fill="var(--wall)" />
      <polygon points={polygon(project(0, 0), project(0, depth), project(0, depth, WALL), project(0, 0, WALL))} fill={darker("var(--wall)", 7)} />
      {windowsX.map((x) => pane([project(x, 0, 1.1), project(x + 2.1, 0, 1.1), project(x + 2.1, 0, 2.5), project(x, 0, 2.5)], `x${x}`))}
      {windowsY.map((y) => pane([project(0, y, 1.1), project(0, y + 2.1, 1.1), project(0, y + 2.1, 2.5), project(0, y, 2.5)], `y${y}`))}
      <Plant x={0.7} y={0.7} size={1.3} />
      <Plant x={width - 0.6} y={0.6} size={1.1} />
      <Plant x={0.6} y={depth - 0.6} size={1.1} />
    </g>
  )
}

/** Agents › Office: a picture of who is at work. A desk opens its agent's page. */
export function OfficeScene({ members }: { members: Member[] }) {
  const place = (m: Member) => (CORE_ORDER.includes(m.name) ? CORE_ORDER.indexOf(m.name) : CORE_ORDER.length)
  // The Assistant has no stored state of its own, so it has no desk here.
  const staff = members.filter((m) => m.name !== "bridge" && m.name !== "ticker_agent").sort((a, b) => place(a) - place(b) || Number(!!a.ticker) - Number(!!b.ticker) || a.name.localeCompare(b.name))
  const columns = Math.max(3, Math.ceil(Math.sqrt(staff.length * 1.3)))
  const rows = Math.ceil(staff.length / columns)
  const width = columns * CELL_WIDTH + 0.6
  const depth = rows * CELL_DEPTH + 0.4
  const desks = staff.map((member, i) => ({ member, x: 1.3 + (i % columns) * CELL_WIDTH, y: 1.2 + Math.floor(i / columns) * CELL_DEPTH }))
  // Whatever is farther from the viewer is drawn first.
  const byDistance = [...desks].sort((a, b) => a.x + a.y - (b.x + b.y))
  const left = project(0, depth)[0] - 12
  const right = project(width, 0)[0] + 12
  const top = -WALL * METRE - 12
  const bottom = project(width, depth)[1] + 16
  return (
    <figure className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <svg role="group" aria-label="The office" viewBox={`${left} ${top} ${right - left} ${bottom - top}`} className={cn("mx-auto block w-full", PALETTE)} style={{ minWidth: (right - left) * 0.9, maxWidth: (right - left) * 1.5 }}>
          <Room width={width} depth={depth} />
          {byDistance.map((d) => <Workstation key={d.member.name} {...d} />)}
          {byDistance.map((d) => <NamePlate key={d.member.name} {...d} />)}
        </svg>
      </div>
      <figcaption className="text-center text-sm text-muted-foreground">Lit screen: working. Amber lamp: waiting. Empty chair: idle.{staff.some((m) => !m.status) && " Faded desk: state not available."} Choose a desk to open its agent.</figcaption>
    </figure>
  )
}
