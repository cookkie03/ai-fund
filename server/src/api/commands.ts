/** `POST /commands/{name}`: hands a typed command to the account's runtime. */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { BRIDGE_COMMAND_NAMES, COMMANDS } from "../runtime/commands/table.ts";
import type { AccountRuntime } from "../runtime/types.ts";
import { fail, invalidInput } from "./auth.ts";

/** The account of a request; throws the 503 answer when it is not running. */
export type Resolve = (c: Context) => AccountRuntime;

const COMMAND_NAMES = new Set([...Object.keys(COMMANDS), ...BRIDGE_COMMAND_NAMES]);

// These are signed: who did it and a key that makes a retry harmless are required.
const SIGNED = new Set(["add_dossier_note", "decide_proposal"]);

/** A saved model or endpoint is read when the runtime starts, so the account must restart. */
function changesModel(payload: unknown): boolean {
  const { changes = {}, dry_run } = payload as { changes?: Record<string, unknown>; dry_run?: boolean };
  return !dry_run && Object.keys(changes).some((key) => key.startsWith("agents.") && /\.(model|endpoint)$/.test(key));
}

/** The command route; `onModelChange` restarts an account named in the path. */
export function commandRoutes(resolve: Resolve, onModelChange: (accountId: string) => Promise<unknown>): Hono {
  const app = new Hono();

  app.post("/commands/:name", async (c) => {
    const asked = c.req.param("name");
    const name = asked.toLowerCase().replaceAll("-", "_");
    if (!COMMAND_NAMES.has(name)) throw fail(404, `Command '${asked}' not found`);

    const text = await c.req.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw fail(400, "The request body is not valid JSON");
    }

    const commandId = c.req.header("idempotency-key") || null;
    const actor = c.req.header("x-actor");
    if (SIGNED.has(name) && (!commandId?.trim() || !actor?.trim())) {
      throw fail(422, "Idempotency-Key and X-Actor are required");
    }

    const runtime = resolve(c);
    let result;
    try {
      result = await runtime.execute(name, payload, actor ?? "client", commandId);
    } catch (error) {
      if (error instanceof z.ZodError) throw invalidInput(error.issues);
      throw error;
    }

    const accountId = c.req.param("accountId");
    if (result.ok && name === "update_settings" && accountId && changesModel(payload)) {
      await onModelChange(accountId);
    }
    return c.json(result, name === "refresh_data" ? 202 : 200);
  });

  return app;
}
