/** The cockpit commands of the Bridge: conversations, stop, decisions on actions and the briefing mark. */
import { z } from "zod";
import { done, external, id, local, refused, text, type CommandTable } from "../runtime/commands/types.ts";
import {
  appendBridgeMessage, createBridgeConversation, getBridgeConversation, setBriefingSeen, updateBridgeConversation,
} from "../storage/office/bridge.ts";
import { decideAction } from "./capital.ts";
import { nowIso, type BridgeContext } from "./context.ts";

const sayInput = z.strictObject({
  conversation_id: z.int().nullish(),
  text: text(1),
  context: z.record(z.string(), z.unknown()).nullish(),
});
const renameInput = z.strictObject({ conversation_id: id, title: text(1, 200) });
const archiveInput = z.strictObject({ conversation_id: id, archived: z.boolean().default(true) });
const stopInput = z.strictObject({ conversation_id: id });
const decideInput = z
  .strictObject({ action_id: id, decision: z.enum(["confirm", "dismiss"]), confirm: z.boolean().default(false) })
  .refine((input) => input.decision !== "confirm" || input.confirm, {
    message: "bridge_action_decide requires confirm: true for decision: 'confirm'",
  });
const seenInput = z.strictObject({ ts: z.string().nullish() });

/** A provisional title: the first words of the first message. */
function titleOf(message: string): string {
  const words = message.split(/\s+/).filter(Boolean);
  const title = words.slice(0, 6).join(" ");
  if (words.length <= 6 && Array.from(title).length <= 35) return title;
  return `${Array.from(title).slice(0, 35).join("")}...`;
}

/** Refuses a command about a conversation that does not exist. */
const notFound = (conversationId: number) => refused(`Conversation ${conversationId} not found`);

/** The command table of one Bridge; `answer` and `stopReply` drive its turns. */
export function bridgeCommands(
  context: BridgeContext,
  turns: { answer(conversationId: number): void; stopReply(conversationId: number): boolean },
) {
  const { db } = context;

  return {
    bridge_say: local("BridgeSay", sayInput, (_, input) => {
      const now = nowIso(context);
      const message = input.text.trim();
      const given = input.conversation_id ?? null;
      if (given !== null && !getBridgeConversation(db, given)) return notFound(given);
      return db.transaction(() => {
        const conversationId = given
          ?? createBridgeConversation(db, { title: titleOf(message), createdTs: now, status: "thinking" });
        if (given !== null) updateBridgeConversation(db, { conversationId, status: "thinking", updatedTs: now });
        const messageId = appendBridgeMessage(db, {
          conversationId, author: "luca", kind: "text", text: message, ts: now, context: input.context,
        });
        db.afterCommit(() => turns.answer(conversationId)); // the turn starts only once the message is saved
        return done({ conversation_id: conversationId, message_id: messageId });
      });
    }),
    bridge_rename_conversation: local("BridgeRenameConversation", renameInput, (_, input) => {
      const conversationId = input.conversation_id;
      if (!getBridgeConversation(db, conversationId)) return notFound(conversationId);
      const title = input.title.trim();
      updateBridgeConversation(db, { conversationId, title, updatedTs: nowIso(context) });
      return done({ conversation_id: conversationId, title });
    }),
    bridge_archive_conversation: local("BridgeArchiveConversation", archiveInput, (_, input) => {
      const { conversation_id: conversationId, archived } = input;
      if (!getBridgeConversation(db, conversationId)) return notFound(conversationId);
      updateBridgeConversation(db, { conversationId, archived, updatedTs: nowIso(context) });
      return done({ conversation_id: conversationId, archived });
    }),
    bridge_stop: local("BridgeStop", stopInput, (_, { conversation_id: conversationId }) =>
      done({ conversation_id: conversationId, stopped: turns.stopReply(conversationId) })),
    bridge_action_decide: external("BridgeActionDecide", decideInput, (_, input, { actor }) =>
      decideAction(context, input, actor, turns.answer)),
    mark_briefing_seen: local("MarkBriefingSeen", seenInput, (_, input) =>
      done({ since: setBriefingSeen(db, input.ts || nowIso(context)) })),
  } satisfies CommandTable;
}
