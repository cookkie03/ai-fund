/**
 * What the pages and the program say to each other, taken from the functions that answer: nothing is written twice.
 * Only types: the browser never receives the code of the program.
 */
import type { z } from "zod";
import type { bridgeCommands } from "../bridge/commands.ts";
import type { Commands } from "../runtime/commands/table.ts";
import type { Reads } from "./reads.ts";

export type { CheckResult, listKeyVendors } from "./account-checks.ts";
export type { Account, AccountChanges, EndpointInput, NewAccount } from "./accounts.ts";
export type { Event } from "../runtime/events.ts";

/** A value after its trip as JSON: decimals and dates arrive as text. */
export type Json<T> =
  unknown extends T ? T
  : T extends { toJSON(): infer Text } ? Text
  : T extends readonly unknown[] | object ? { [K in keyof T]: Json<T[K]> }
  : T;

export type ReadName = keyof Reads;
/** The filters of a read. In the address everything is text, so a number is as good. */
export type ReadQuery<N extends ReadName> = {
  [K in keyof z.input<Reads[N]["schema"]>]:
    string extends z.input<Reads[N]["schema"]>[K] ? string | number | boolean : z.input<Reads[N]["schema"]>[K];
};
export type ReadAnswer<N extends ReadName> = Json<Awaited<ReturnType<Reads[N]["run"]>>>;

type AllCommands = Commands & ReturnType<typeof bridgeCommands>;
export type CommandName = keyof AllCommands;
export type CommandInput<N extends CommandName> = z.input<AllCommands[N]["schema"]>;
/** `ok: false` is a refusal with its reasons, not an error. */
export type CommandAnswer<N extends CommandName> = Json<Awaited<ReturnType<AllCommands[N]["run"]>>>;
