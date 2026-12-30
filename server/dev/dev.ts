/**
 * Development only: starts the engine and the cockpit together, and Ctrl+C stops both.
 *
 *     npm run dev                   # the real engine, with your accounts
 *     npm run dev -- --synthetic    # invented data, no broker and no LLM
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const SERVER = join(import.meta.dirname, "..");
const SYNTHETIC_DIR = join(SERVER, "..", "var", "synthetic");
const synthetic = process.argv.includes("--synthetic");
const enginePort = process.env.AI_FUND_API_PORT ?? "8765";
const env = { ...process.env, COCKPIT_RUNTIME_URL: `http://127.0.0.1:${enginePort}` };

// Invented data is written again at every start, so that its dates are those of today.
if (synthetic) rmSync(SYNTHETIC_DIR, { recursive: true, force: true });
const engine = synthetic
  ? ["dev/host.ts", "--port", enginePort, "--data-dir", SYNTHETIC_DIR]
  : ["--watch", "src/main.ts", "run", "--port", enginePort];

/** Starts a program in its own process group, so that whatever it starts can be stopped with it. */
function start(command: string, args: string[], folder: string): ChildProcess {
  return spawn(command, args, { cwd: folder, env, stdio: "inherit", detached: true });
}

const programs = [
  start(process.execPath, engine, SERVER),
  start("npm", ["run", "dev"], join(SERVER, "..", "frontend")),
];

/** Stops both programs and everything they started. */
function stopAll(): void {
  for (const { pid, exitCode, signalCode } of programs) {
    if (pid && exitCode === null && signalCode === null) process.kill(-pid, "SIGTERM");
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stopAll);
for (const program of programs) {
  // One program without the other is useless.
  program.on("exit", (code) => {
    process.exitCode ||= code ?? 0;
    stopAll();
  });
}
