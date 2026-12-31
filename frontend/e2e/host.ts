import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const SERVER = path.resolve(import.meta.dirname, "../../server")
const PORT = Number(process.env.E2E_PORT ?? 8791)

/** The synthetic cockpit host (server/dev/host.ts) on a new database, which can be stopped and started again. */
export class Host {
  readonly url = `http://127.0.0.1:${PORT}`
  private dataDir = ""
  private process: ChildProcess | null = null

  /** Start the host and wait until it answers; after `stop` it opens the same data again. */
  async start(): Promise<void> {
    if (await this.answers()) throw new Error(`Port ${PORT} is already in use: set E2E_PORT to a free one`)
    // Made here and not in the constructor: Playwright loads the test file in more than one process.
    this.dataDir ||= mkdtempSync(path.join(tmpdir(), "ai-fund-e2e-"))
    const script = ["dev/host.ts", "--port", String(PORT), "--data-dir", this.dataDir, "--step-seconds", "0.05"]
    // Its own process group, so that anything it starts stops with it.
    this.process = spawn(process.execPath, script, { cwd: SERVER, stdio: "inherit", detached: true })
    for (let i = 0; i < 120; i++) {
      if (this.process.exitCode !== null) throw new Error(`The cockpit host stopped with code ${this.process.exitCode}`)
      if (await this.answers()) return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    throw new Error("The cockpit host did not start within 60 seconds")
  }

  /** Kill the host without warning, as a crash does, and wait until it is gone. */
  async stop(): Promise<void> {
    const pid = this.process?.pid
    this.process = null
    while (pid && killGroup(pid)) await new Promise((resolve) => setTimeout(resolve, 50))
  }

  /** Stop for good and delete the synthetic data. */
  async remove(): Promise<void> {
    await this.stop()
    if (this.dataDir) rmSync(this.dataDir, { recursive: true, force: true })
  }

  /** Rows read from the account's database file, not through the API. */
  rows(sql: string, account = "acc_1"): Record<string, unknown>[] {
    const db = new DatabaseSync(path.join(this.dataDir, `accounts/${account}/office.db`), { readOnly: true })
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }

  /** Whether a host answers on the port. */
  private async answers(): Promise<boolean> {
    return fetch(`${this.url}/healthz`).then((res) => res.ok, () => false)
  }
}

/** True while some process of the group was still there to receive the signal. */
function killGroup(pid: number): boolean {
  try {
    return process.kill(-pid, "SIGKILL")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}
