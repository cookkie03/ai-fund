/** The parameters of a read: how they are checked, and the error of a request that cannot be answered. */
import type { Context } from "hono";
import { z } from "zod";

/** A request that cannot be answered; `detail` is what the body says. */
export class ReadError extends Error {
  status: 404 | 422;
  detail: unknown;

  constructor(status: 404 | 422, detail: unknown) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
    this.status = status;
    this.detail = detail;
  }
}

/** The query checked against its schema; a wrong or missing parameter is a 422 that names it. */
export function readQuery<T extends z.ZodType>(context: Context, schema: T): z.infer<T> {
  const result = schema.safeParse(context.req.query());
  if (result.success) return result.data;
  throw new ReadError(422, result.error.issues.map((issue) => ({
    loc: ["query", ...issue.path.map(String)], msg: issue.message,
  })));
}

/** A whole number written in the address. */
export const integer = z.string().regex(/^\s*[+-]?\d+\s*$/, "Input should be a valid integer").transform(Number);
const DATE_TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/;
/** An ISO date and time; `zoned` says in the message of the caller whether the zone was given. */
export const dateTime = z.string().regex(DATE_TIME, "Input should be a valid datetime").optional();
/** True when the time of a `dateTime` parameter says its zone. */
export const hasZone = (value: string) => /(Z|[+-]\d\d:?\d\d)$/.test(value);
