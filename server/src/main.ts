/** The `ai-fund` command: starts the program, or reads and commands one that is running. */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { READ_NAMES } from "./api/reads.ts";
import { CallError, createClient, EXIT_CODES } from "./client.ts";
import { API_HOST, API_PORT, envValue } from "./config/env.ts";
import { DEFAULT_API_HOST, DEFAULT_API_PORT } from "./config/defaults.ts";
import { startEngine } from "./engine.ts";
import { errorText, logger } from "./log.ts";
import { BRIDGE_COMMAND_NAMES, COMMANDS } from "./runtime/commands/table.ts";

const log = logger("main");

const HELP = `ai-fund run [--host H] [--port P]        start the cockpit and the agents
ai-fund status                          state of the running account
ai-fund accounts                        accounts of the instance
ai-fund read NAME [filter=value ...]    read data, for example: ai-fund read cycles ticker=AAPL limit=5
ai-fund command NAME [JSON] --yes       change something, for example:
                                        ai-fund command add_watchlist '{"ticker":"AAPL"}' --yes
ai-fund names                           names accepted by read and command

Options: --url ADDRESS   --account ID   --timeout SECONDS   --id COMMAND_ID (repeats a command safely)
Answers are JSON on stdout, errors {"error": {"code", "message", "reasons"}} on stderr.
Exit codes: ${Object.entries(EXIT_CODES).map(([name, code]) => `${name} ${code}`).join(", ")}
`;

const OPTIONS = {
  host: { type: "string" }, port: { type: "string" }, url: { type: "string" }, account: { type: "string" },
  timeout: { type: "string" }, id: { type: "string" }, yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
} as const;

/** A usage error: the message is shown with the hint to read the help. */
const wrong = (message: string) => new CallError("invalid_input", `${message}. See: ai-fund --help`);

/** Text as a whole number from 1 to `max`; `name` says in the error what it was. */
function numberFrom(text: string, name: string, max: number): number {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < 1 || value > max) throw wrong(`${name} must be a number from 1 to ${max}`);
  return value;
}

/** Starts the program and returns when Ctrl+C or `docker stop` has closed everything. */
async function run(host: string, port: number): Promise<void> {
  const engine = await startEngine({ host, port });
  log.info(`AI Fund is running on http://${host}:${engine.port} (Ctrl+C to stop)`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  log.info("Stopping");
  await engine.stop();
}

/** The `name=value` arguments as an object. */
function filtersFrom(words: string[]): Record<string, string> {
  return Object.fromEntries(words.map((word) => {
    const at = word.indexOf("=");
    if (at < 1) throw wrong(`Not a filter: ${word}`);
    return [word.slice(0, at), word.slice(at + 1)];
  }));
}

/** The JSON object typed for a command. */
function payloadFrom(text = "{}"): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw wrong("The payload is not valid JSON");
  }
}

/** Runs one command line and returns what to print, or undefined for nothing. */
export async function main(argv: string[]): Promise<unknown> {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw wrong(errorText(error));
  }
  const { values, positionals: [verb, name, ...rest] } = parsed;
  if (values.help || !verb) return HELP;

  if (verb === "run") {
    const port = values.port ?? envValue(API_PORT, process.env, String(DEFAULT_API_PORT));
    return run(values.host ?? envValue(API_HOST, process.env, DEFAULT_API_HOST), numberFrom(port, "The port", 65535));
  }
  if (verb === "names") {
    return { read: READ_NAMES, command: [...Object.keys(COMMANDS), ...BRIDGE_COMMAND_NAMES] };
  }

  const client = createClient({
    url: values.url, account: values.account, readOnly: verb !== "command",
    timeoutMs: numberFrom(values.timeout ?? "30", "The timeout", 3600) * 1000,
  });
  if (verb === "status") return client.health();
  if (verb === "accounts") return client.get("/v1/accounts");
  if (!name || !["read", "command"].includes(verb)) throw wrong(`Unknown command: ${argv.join(" ")}`);
  if (verb === "read") return client.read(name, filtersFrom(rest));
  const payload = payloadFrom(rest[0]);
  if (!values.yes) throw new CallError("confirmation_required", "Nothing was changed: confirm it with --yes");
  return client.command(name, payload, values.id ?? randomUUID());
}

if (import.meta.main) {
  try {
    const answer = await main(process.argv.slice(2));
    if (answer !== undefined) console.log(typeof answer === "string" ? answer : JSON.stringify(answer, null, 2));
  } catch (error) {
    const { code, message, reasons } = error instanceof CallError
      ? error
      : { code: "runtime_error" as const, message: errorText(error), reasons: [] };
    console.error(JSON.stringify({ error: { code, message, reasons } }, null, 2));
    process.exitCode = EXIT_CODES[code];
  }
}
