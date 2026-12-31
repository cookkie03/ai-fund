/** Answers the adapters' requests from the recorded files, without the network. */
import { readFileSync } from "node:fs";
import { afterEach } from "node:test";

/** The text of a file in `fixtures/`. */
export function fixture(name: string): string {
  return readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8");
}

type Answer = string | Response | (() => Response);
export type Call = { url: string; headers: Headers };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Serves the first route whose text is in the address; returns the requests made. Any other address fails. */
export function serve(routes: [string, Answer][]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, headers: new Headers(init?.headers) });
    const route = routes.find(([part]) => url.includes(part));
    if (!route) throw new Error(`Unexpected request: ${url}`);
    const answer = route[1];
    if (typeof answer === "function") return answer();
    return typeof answer === "string" ? new Response(answer) : answer.clone();
  };
  return calls;
}

/** The requests Yahoo makes before its first data request (cookie and session token). */
export const YAHOO_SESSION: [string, Answer][] = [
  ["getcrumb", "crumb"],
  ["finance.yahoo.com/quote/", () => new Response("", { headers: { "set-cookie": "A1=x; Domain=.yahoo.com" } })],
  ["fc.yahoo.com", () => new Response("", { headers: { "set-cookie": "A1=x; Domain=.yahoo.com" } })],
];
