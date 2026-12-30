/** RSS and Atom feeds chosen by the user, downloaded with a size limit, a time limit and checked redirects. */
import { lookup } from "node:dns/promises";
import { BlockList, isIPv6 } from "node:net";
import { toIso } from "../../clock.ts";
import { VendorUnavailable } from "./http.ts";
import { children, find, parseXml, textOf, type XmlNode } from "./xml.ts";

export type FeedItem = {
  headline: string;
  summary: string | null;
  url: string;
  published_at: string;
  source: string;
};

export type FeedOptions = {
  timeoutMs?: number;
  maxBytes?: number;
  /** Says whether a redirect may lead to this host. */
  isPublic?: (host: string) => Promise<boolean>;
};

const MAX_REDIRECTS = 5;

// Loopback, private, link-local and other addresses that are not on the public internet.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7],
  ["fe80::", 10], ["ff00::", 8],
] as const) PRIVATE.addSubnet(net, bits, "ipv6");

/** True when every address of the host is public, not on a private network. */
async function isPublicHost(host: string): Promise<boolean> {
  const addresses = await lookup(host.replace(/^\[|\]$/g, ""), { all: true });
  return addresses.every(({ address }) => !PRIVATE.check(address, isIPv6(address) ? "ipv6" : "ipv4"));
}

/** The body of the feed, following redirects one at a time to check where each one leads. */
async function download(address: string, options: FeedOptions): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000); // for the whole download, redirects included
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, { redirect: "manual", signal });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      // The user chose the first address, which may be on the local network. A redirect is chosen by
      // the remote site: it must not reach services that only we can see.
      const web = url.protocol === "http:" || url.protocol === "https:";
      if (!web || !(await (options.isPublic ?? isPublicHost)(url.hostname))) {
        throw new Error(`Feed redirect to a non-public address refused: ${url.protocol}//${url.host}`);
      }
      continue;
    }
    if (!response.ok) throw new VendorUnavailable(`Feed answered HTTP ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > maxBytes) throw new Error("Feed content exceeds maximum size limit");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error(`Feed redirected more than ${MAX_REDIRECTS} times`);
}

/** The text of a feed in the encoding its XML declaration names, UTF-8 otherwise. */
function decodeFeed(body: Uint8Array): string {
  const declared = /^<\?xml[^>]*encoding=["']([\w-]+)["']/.exec(Buffer.from(body.subarray(0, 200)).toString("latin1"));
  return new TextDecoder(declared?.[1] ?? "utf-8").decode(body);
}

/** The date of an item; a missing or unreadable one is now, one without a zone is UTC. Issue #178. */
function published(text: string | null): string {
  if (!text) return toIso(new Date());
  const zoned = /(Z|GMT|UT|[+-]\d\d:?\d\d|[ECMP][SD]T)$/.test(text);
  const date = new Date(zoned ? text : text.includes(",") ? `${text} GMT` : `${text}Z`);
  return toIso(Number.isNaN(date.getTime()) ? new Date() : date);
}

/** One news item from an RSS entry; null when the title or link is missing. */
function rssItem(node: XmlNode, source: string): FeedItem | null {
  const headline = textOf(node, "title");
  const url = textOf(node, "link");
  if (!headline || !url) return null;
  const summary = textOf(node, "description");
  return { headline, summary, url, published_at: published(textOf(node, "pubDate")), source };
}

/** One news item from an Atom entry; null when the title or link is missing. */
function atomEntry(node: XmlNode, source: string): FeedItem | null {
  const headline = textOf(node, "title");
  const link = find(node, "link");
  const url = link?.attrs.href ?? textOf(node, "link");
  if (!headline || !url) return null;
  const summary = textOf(node, "summary") ?? textOf(node, "content");
  const date = textOf(node, "updated") ?? textOf(node, "published");
  return { headline, summary, url: url.trim(), published_at: published(date), source };
}

/** The items of an RSS 2.0 or Atom feed; `name` is stored as their source. */
export async function fetchFeed(url: string, name: string, options: FeedOptions = {}): Promise<FeedItem[]> {
  if (!/^https?:\/\//.test(url)) throw new Error(`Invalid RSS URL scheme: ${url}`);
  const root = parseXml(decodeFeed(await download(url, options)).trim());
  const channel = find(root, "channel");
  const items = channel
    ? children(channel, "item").map((node) => rssItem(node, name))
    : children(root, "entry").map((node) => atomEntry(node, name));
  return items.filter((item) => item !== null);
}
