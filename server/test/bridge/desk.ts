/** Test harness: the Bridge of one account, its real commands, a scripted model, a fake broker and a fixed clock. */
import assert from "node:assert/strict";

import { scriptedHarness, type Script } from "../../src/agents/scripted-harness.ts";
import { createBridge } from "../../src/bridge/bridge.ts";
import type { BridgeContext } from "../../src/bridge/context.ts";
import type { Env } from "../../src/config/env.ts";
import { officeSettingsSchema } from "../../src/config/office-settings.ts";
import { ensureSchema } from "../../src/data/cache-writes.ts";
import { createExecute } from "../../src/runtime/commands/execute.ts";
import type { AccountRuntime } from "../../src/runtime/types.ts";
import { getBridgeAction, getBridgeConversation, listBridgeMessages } from "../../src/storage/office/bridge.ts";
import type { OfficeDb } from "../../src/storage/office-db.ts";
import { commandDesk, NOW } from "../runtime/commands/desk.ts";

export { NOW };

/** Builds a started Bridge on a test office. */
export function bridgeDesk(script: Script = [], options: { db?: OfficeDb; env?: Env } = {}) {
  const base = commandDesk({ db: options.db });
  const { db, office, events, broker } = base;
  ensureSchema(db);
  const harness = scriptedHarness(script);
  let execute: AccountRuntime["execute"];
  const context: BridgeContext = {
    db,
    events,
    clock: office.flow.clock,
    env: options.env ?? {},
    settingsAtStart: officeSettingsSchema.parse({}),
    /** The settings of the office. */
    settings: () => office.settings,
    broker,
    marketData: office.marketData,
    /** A connected account with nothing scheduled. */
    status: () => ({ brokerConfigured: true, streamConnected: false, streamError: null, nextRuns: {} }),
    harness,
    /** Runs a command with the table built below. */
    execute: (...args) => execute(...args),
  };
  const bridge = createBridge(context);
  execute = createExecute({ ...base.context, env: context.env }, bridge.commands);
  bridge.start();

  const desk = {
    ...base,
    context,
    harness,
    bridge,
    execute: context.execute,
    /** Sends a message of the user and waits for the whole answer. */
    async say(text: string, conversationId?: number): Promise<number> {
      const result = await execute("bridge_say", { conversation_id: conversationId, text }, "luca");
      assert.ok(result.ok, result.reasons.join());
      await bridge.settled();
      return result.data.conversation_id as number;
    },
    /** Answers a proposed action as the cockpit does. */
    async decide(actionId: number, decision: "confirm" | "dismiss" = "confirm") {
      const result = await execute(
        "bridge_action_decide", { action_id: actionId, decision, confirm: decision === "confirm" }, "cockpit",
      );
      await bridge.settled();
      return result;
    },
    /** A stored conversation. */
    conversation: (id: number) => getBridgeConversation(db, id)!,
    /** The messages of a conversation. */
    messages: (id: number) => listBridgeMessages(db, id),
    /** A stored action. */
    action: (id = 1) => getBridgeAction(db, id)!,
    /** The events of one type. */
    published: (type: string) => events.since(0).filter((event) => event.type === type),
  };
  return desk;
}

/** A script that proposes one capital action, then says so; later turns answer "Noted.". */
export function proposing(command: string, payload: object): Script {
  return [
    {
      tool_calls: [{ id: "p", name: "propose_action", args: { command, payload, summary: `Run ${command}` } }],
      done: false,
    },
    { content: "Proposed; confirm it in the cockpit." },
    { content: "Noted." },
  ];
}
