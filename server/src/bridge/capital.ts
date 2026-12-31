/**
 * Actions that move money or change limits. The model only proposes them: they are stored with their preview and
 * run only when the user confirms them in the cockpit, with exactly the stored payload, at most once.
 */
import { z } from "zod";
import type { ToolSpec } from "../agents/types.ts";
import { isHalted } from "../execution/system-halt.ts";
import { errorText, logger } from "../log.ts";
import { COMMANDS } from "../runtime/commands/table.ts";
import type { CommandResult } from "../runtime/types.ts";
import {
  createBridgeAction, getBridgeAction, updateBridgeAction, type BridgeAction,
} from "../storage/office/bridge.ts";
import { getOrder } from "../storage/office/orders.ts";
import { defineTool } from "../tools/tool.ts";
import { hideKeys, nowIso, say, type BridgeContext } from "./context.ts";

const log = logger("bridge.capital");

/** The commands that can be proposed, with the flags their confirmation sets. */
const CAPITAL_COMMANDS = {
  approve_order: { confirm: true },
  reject_order: {},
  close_position: { confirm: true, dry_run: false },
  modify_exit: { confirm: true, dry_run: false },
  decide_proposal: { confirm: true },
  halt: { confirm: true },
  resume: { confirm: true },
  update_risk_limits: { confirm: true },
} as const;

type CapitalCommand = keyof typeof CAPITAL_COMMANDS;
type Payload = Record<string, unknown>;
type Preview = { ok: boolean; reasons: string[]; detail: object };

const UNKNOWN_OUTCOME =
  "The outcome is unknown: AI Fund stopped while it was running. Check the orders and positions.";

/** The payload as it is run once confirmed. */
function confirmedPayload(command: CapitalCommand, payload: Payload): Payload {
  return { ...payload, ...CAPITAL_COMMANDS[command] };
}

/** Why the command would refuse this payload, or null. */
function invalid(command: CapitalCommand, payload: Payload): string | null {
  const parsed = COMMANDS[command]!.schema.safeParse(confirmedPayload(command, payload));
  return parsed.success ? null : `Invalid payload for ${command}: ${z.prettifyError(parsed.error)}`;
}

/** A preview that says the action can run. */
const allowed = (detail: object = {}): Preview => ({ ok: true, reasons: [], detail });
/** A preview that says why the action would be refused. */
const blocked = (reason: string): Preview => ({ ok: false, reasons: [reason], detail: {} });

/** What confirming would do, as far as it can be said before; changes nothing. */
async function preview(context: BridgeContext, command: CapitalCommand, payload: Payload): Promise<Preview> {
  const { db } = context;
  if (command === "close_position" || command === "modify_exit") {
    const result = await context.execute(command, { ...payload, dry_run: true, confirm: false }, "bridge");
    return { ok: result.ok, reasons: result.reasons, detail: result.data };
  }
  if (command === "approve_order") {
    const id = payload.order_id as number;
    const order = getOrder(db, id);
    if (!order) return blocked(`Order ${id} not found`);
    // Waiting for the user is `approval_status`; `status` only says the order was not sent.
    const approval = order.approval_status;
    if (approval !== "pending") return blocked(`Order ${id} is '${approval}', not 'pending_approval'`);
    if (isHalted(db)) return blocked("System is halted: all order submissions blocked");
    return allowed({ order_id: id, ticker: order.ticker });
  }
  if (command === "decide_proposal") {
    const id = payload.proposal_id as number;
    const proposal = db.get("SELECT * FROM proposals WHERE id = ?", id);
    if (!proposal) return blocked(`Proposal ${id} not found`);
    if (proposal.status !== "pending") return blocked(`Proposal ${id} is already '${proposal.status}'`);
    return allowed({ proposal_id: id, ticker: proposal.ticker });
  }
  return allowed();
}

/** The one tool of the model for money: it stores a pending action and tells `onProposed` its id. */
export function proposeActionTool(
  context: BridgeContext, conversationId: number, onProposed: (actionId: number) => void,
): ToolSpec {
  return defineTool({
    name: "propose_action",
    description:
      "Propose a capital-affecting action (approve/reject order, close position, modify exit, decide proposal, " +
      "halt, resume, update risk limits). Validates payload, prepares preview, and saves action as pending.",
    input: z.object({
      command: z.enum(Object.keys(CAPITAL_COMMANDS) as [CapitalCommand, ...CapitalCommand[]])
        .describe("Capital-affecting command to propose"),
      payload: z.record(z.string(), z.unknown()).describe("Parameters for the command"),
      summary: z.string().describe("Brief human-readable summary of the proposed action"),
    }),
    execute: async ({ command, payload, summary }) => {
      const problem = invalid(command, payload);
      if (problem) throw new Error(problem);
      const shown = await preview(context, command, payload);
      const action = {
        conversation_id: conversationId,
        command,
        payload,
        summary: summary.trim(),
        capital: true,
        status: "pending",
        preview: shown,
      };
      const id = createBridgeAction(context.db, {
        conversationId, command, payload, summary: action.summary, preview: shown, createdTs: nowIso(context),
      });
      onProposed(id);
      return { id, ...action, result_reasons: [], decided_ts: null, decided_by: null };
    },
  });
}

/** Moves a pending action on; false when somebody else got there first. */
function claim(context: BridgeContext, actionId: number, status: "confirmed" | "dismissed"): boolean {
  return context.db.run(
    "UPDATE bridge_actions SET status = ? WHERE id = ? AND status = 'pending'", status, actionId,
  ).changes === 1;
}

/** Stores how an action ended and who decided it. */
function finish(
  context: BridgeContext, action: BridgeAction, status: "executed" | "failed", reasons: string[], actor: string,
): void {
  updateBridgeAction(context.db, {
    actionId: action.id, status, resultReasons: reasons, decidedTs: nowIso(context), decidedBy: actor,
  });
}

/** Runs the confirmed command; a failure to run is an answer, not an exception. */
async function runConfirmed(context: BridgeContext, action: BridgeAction): Promise<CommandResult> {
  const command = action.command as CapitalCommand;
  try {
    // The key makes a second run of the same action answer "unknown outcome" instead of acting again.
    return await context.execute(
      command, confirmedPayload(command, action.payload), "luca", `bridge-action:${action.id}`,
    );
  } catch (error) {
    const reason = hideKeys(context.env, errorText(error));
    log.error(`Action ${action.id} (${command}) failed: ${reason}`);
    return { ok: false, data: {}, reasons: [reason] };
  }
}

/** The user's answer to a pending action. `followUp` asks the Bridge to comment on what happened. */
export async function decideAction(
  context: BridgeContext,
  input: { action_id: number; decision: "confirm" | "dismiss" },
  actor: string,
  followUp: (conversationId: number) => void,
) {
  const { action_id: actionId, decision } = input;
  /** Answers the decision with a refusal. */
  const refuse = (reason: string) => ({ ok: false, data: {}, reasons: [reason] });
  const action = getBridgeAction(context.db, actionId);
  if (!action) return refuse(`Action ${actionId} not found`);
  if (action.status !== "pending") return refuse(`Action ${actionId} is not pending (status: '${action.status}')`);
  const conversationId = action.conversation_id;

  if (decision === "dismiss") {
    context.db.transaction(() => {
      if (!claim(context, actionId, "dismissed")) return;
      updateBridgeAction(context.db, {
        actionId, status: "dismissed", decidedTs: nowIso(context), decidedBy: actor,
      });
      say(context, conversationId, "text", `Action '${action.summary}' rejected by ${actor}.`);
    });
    return { ok: true, data: { action_id: actionId, status: "dismissed" }, reasons: [] };
  }

  const command = action.command as CapitalCommand;
  if (!Object.hasOwn(CAPITAL_COMMANDS, command)) return refuse(`Unknown capital command '${command}'`);
  const problem = invalid(command, action.payload);
  if (problem) {
    finish(context, action, "failed", [problem], actor);
    return refuse(problem);
  }
  // Claimed before anything leaves: a second click, or a restart, cannot run it again.
  if (!claim(context, actionId, "confirmed")) return refuse(`Action ${actionId} is not pending`);

  const result = await runConfirmed(context, action);
  const status = result.ok ? "executed" : "failed";
  context.db.transaction(() => {
    finish(context, action, status, result.ok ? [] : result.reasons, actor);
    if (result.ok) say(context, conversationId, "text", `Action '${action.summary}' executed successfully.`);
    else {
      const reasons = result.reasons.join(", ");
      say(context, conversationId, "error", `Execution failed for action '${action.summary}': ${reasons}.`);
    }
  });
  followUp(conversationId);
  const data = { action_id: actionId, status, ...(result.ok ? { result: result.data } : {}) };
  return { ok: result.ok, data, reasons: result.ok ? [] : result.reasons };
}

/** Closes the actions that were running when the process stopped: they are never run again. */
export function closeInterruptedActions(context: BridgeContext): void {
  const rows = context.db.all<{ id: number }>("SELECT id FROM bridge_actions WHERE status = 'confirmed'");
  for (const { id } of rows) {
    const action = getBridgeAction(context.db, id)!;
    context.db.transaction(() => {
      finish(context, action, "failed", [UNKNOWN_OUTCOME], "system");
      say(context, action.conversation_id, "error",
        `Execution failed for action '${action.summary}': ${UNKNOWN_OUTCOME}`);
    });
  }
}
