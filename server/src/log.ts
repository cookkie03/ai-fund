/** Log lines on stderr: time, level, area, text and, for errors, the stack. */

type Level = "debug" | "info" | "warning" | "error";

/** Writes one line; a "debug" one only with AI_FUND_DEBUG set. */
function write(level: Level, area: string, text: string, error?: unknown): void {
  if (level === "debug" && !process.env.AI_FUND_DEBUG) return;
  const detail = error === undefined ? "" : `\n${error instanceof Error ? error.stack : String(error)}`;
  process.stderr.write(`${new Date().toISOString()} ${level.toUpperCase()} ${area}: ${text}${detail}\n`);
}

/** The logger of one module, for example `const log = logger("execution.order-flow")`. */
export function logger(area: string) {
  return {
    debug: (text: string) => write("debug", area, text),
    info: (text: string) => write("info", area, text),
    warning: (text: string, error?: unknown) => write("warning", area, text, error),
    error: (text: string, error?: unknown) => write("error", area, text, error),
  };
}

/** The message of anything that was thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
