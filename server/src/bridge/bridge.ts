/** The Bridge of one account: the assistant the user chats with, and the work it has in progress. */
import { logger } from "../log.ts";
import { updateBridgeConversation } from "../storage/office/bridge.ts";
import { writeBriefingSummary } from "./briefing.ts";
import { closeInterruptedActions } from "./capital.ts";
import { bridgeCommands } from "./commands.ts";
import { hideKeys, nowIso, showStatus, type BridgeContext } from "./context.ts";
import { runTurn, SHUTTING_DOWN } from "./turn.ts";

const log = logger("bridge");

type Running = { abort: AbortController; again: boolean; done: Promise<void> };

/** A Bridge that does nothing until `start`, or until a command or a relayed reply asks for an answer. */
export function createBridge(context: BridgeContext) {
  const { db } = context;
  const turns = new Map<number, Running>();
  const summaries = new Map<string, Promise<void>>();
  let stopping = new AbortController();

  /** Writes the briefing summary since `since` if it is missing; callers for the same time share one run. */
  function ensureBriefingSummary(since: string): Promise<void> {
    if (stopping.signal.aborted) return Promise.resolve();
    let running = summaries.get(since);
    if (!running) {
      running = Promise.resolve()
        .then(() => writeBriefingSummary(context, since, stopping.signal))
        .finally(() => summaries.delete(since));
      summaries.set(since, running);
    }
    return running;
  }

  /** Answers a conversation in the background; during a turn, one more turn follows it. */
  function answer(conversationId: number): void {
    if (stopping.signal.aborted) return;
    const current = turns.get(conversationId);
    if (current) {
      current.again = true;
      return;
    }
    const running: Running = { abort: new AbortController(), again: false, done: Promise.resolve() };
    turns.set(conversationId, running);
    running.done = Promise.resolve()
      .then(() => runTurn(context, conversationId, running.abort.signal, ensureBriefingSummary))
      .catch((error) => log.error(`Conversation ${conversationId} not closed: ${hideKeys(context.env, String(error))}`))
      .then(() => {
        turns.delete(conversationId);
        if (running.again) answer(conversationId);
      });
  }

  /** Interrupts the reply in progress; false when there is none. */
  function stopReply(conversationId: number): boolean {
    const running = turns.get(conversationId);
    running?.abort.abort();
    return Boolean(running);
  }

  /** Closes what a stopped process left open, then listens to the replies of the agents. */
  function start(): void {
    stopping = new AbortController();
    closeInterruptedActions(context);
    for (const { id } of db.all<{ id: number }>("SELECT id FROM bridge_conversations WHERE status = 'thinking'")) {
      if (turns.has(id)) continue;
      updateBridgeConversation(db, { conversationId: id, status: "idle", updatedTs: nowIso(context) });
      showStatus(context, id, "idle");
    }
    db.onBridgeRelay = answer;
  }

  /** Waits until no turn and no summary is running. */
  async function settled(): Promise<void> {
    while (turns.size || summaries.size) {
      await Promise.allSettled([...turns.values()].map((turn) => turn.done).concat([...summaries.values()]));
    }
  }

  /** Interrupts everything and waits for it: the database can be closed afterwards. */
  async function stop(): Promise<void> {
    stopping.abort();
    delete db.onBridgeRelay;
    for (const running of turns.values()) running.abort.abort(SHUTTING_DOWN);
    await settled();
  }

  const commands = bridgeCommands(context, { answer, stopReply });
  return { commands, answer, stopReply, ensureBriefingSummary, start, stop, settled };
}

/** What `createBridge` returns. */
export type Bridge = ReturnType<typeof createBridge>;
