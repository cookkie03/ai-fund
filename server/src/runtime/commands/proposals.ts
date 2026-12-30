/** `decide_proposal`: the user decides in the Portfolio Manager's place, on the same path and Risk Gate. */
import { z } from "zod";
import { logger } from "../../log.ts";
import { getActiveCycle } from "../../storage/office/cycles.ts";
import { decideProposal } from "../../tools/portfolio-manager.ts";
import { toolContextFor } from "../../workflows/context.ts";
import { executeProposal } from "../../workflows/cycle-decisions.ts";
import { done, external, id, NO_BROKER, refused, text, type CommandContext, type CommandTable } from "./types.ts";

const log = logger("runtime.commands");

const input = z.strictObject({
  proposal_id: id,
  action: z.enum(["accept", "defer", "reject", "ask"]),
  reason: text(1, 10000),
  when: z.string().nullish(),
  confirm: z.boolean().default(false),
  sizing_fraction: z.number().nullish(), // sent by the cockpit, not used
  next_check_date: z.string().nullish(), // sent by the cockpit, not used
});

type Proposal = { id: number; ticker: string; direction: string; cycle_id: number | null };

/** Changes the status of a proposal only if it still has the expected one. */
function moveProposal(context: CommandContext, proposalId: number, from: string, to: string): void {
  context.db.run("UPDATE proposals SET status = ? WHERE id = ? AND status = ?", to, proposalId, from);
}

const decide = external("DecideProposal", input, async (context, command, { actor }) => {
  if (!command.confirm) return refused("decide_proposal requires confirm: true");
  const { office } = context;
  if (!office) return refused(NO_BROKER);
  const proposalId = command.proposal_id;
  const accept = command.action === "accept";
  const proposal = context.db.get<Proposal>(
    "SELECT id, ticker, direction, cycle_id FROM proposals WHERE id = ?", proposalId,
  );
  try {
    if (accept && (!proposal || getActiveCycle(context.db, proposal.ticker))) {
      throw new Error("Cannot accept an unknown proposal or while its ticker cycle is active");
    }
    const decision = {
      proposal_id: proposalId, action: command.action, reason: command.reason, when: command.when ?? null,
    };
    const decided = await decideProposal(toolContextFor(office), decision, actor);
    if (!accept) return done(decided);
    // "processing" until the order is known: the proposal is not shown as accepted before.
    moveProposal(context, proposalId, "accepted", "processing");
    const cycle = { office, ticker: proposal!.ticker, cycleId: proposal!.cycle_id ?? 0 };
    const sent = await executeProposal(cycle, proposal!);
    return sent.accepted ? done({ ...decided, order_id: sent.orderId }) : refused(sent.reason);
  } catch (error) {
    if (accept) moveProposal(context, proposalId, "processing", "deferred");
    log.error(`Decision on proposal ${proposalId} failed`, error);
    return refused((error as Error).message);
  }
});

export const proposalCommands = { decide_proposal: decide } satisfies CommandTable;
