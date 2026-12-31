import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { alpacaNews } from "../../../src/data/vendors/alpaca-news.ts";
import { VendorRefused } from "../../../src/data/vendors/http.ts";
import { fetchFeed } from "../../../src/data/vendors/rss-news.ts";
import { parseXml } from "../../../src/data/vendors/xml.ts";
import { fixture, serve } from "./fake.ts";

const range = [new Date("2026-12-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z")] as const;

// alpaca-news.json is written from Alpaca's documentation: there was no key to record a real answer.
test("Alpaca news: only complete articles about the symbols and inside the window", async () => {
  const calls = serve([["v1beta1/news", fixture("alpaca-news.json")]]);
  const articles = await alpacaNews([" aapl", "AAPL"], ...range, "id", "secret");
  assert.deepEqual(articles, [{
    headline: "Apple supplier raises guidance", summary: null, url: "https://example.com/news/1",
    published_at: "2026-12-29T15:00:00Z", source: "benzinga", symbols: ["AAPL"],
  }]);
  assert.equal(calls[0]!.headers.get("apca-api-secret-key"), "secret");
  assert.doesNotMatch(calls[0]!.url, /secret/);
  await assert.rejects(alpacaNews(["AAPL"], ...range, "", ""), VendorRefused);
  serve([["v1beta1/news", new Response("", { status: 403 })]]);
  await assert.rejects(alpacaNews(["AAPL"], ...range, "id", "bad"), VendorRefused);
});

test("XML: entities and CDATA; a broken document is an error", () => {
  const root = parseXml(`<?xml version="1.0"?><!-- c --><a k="1&amp;2"><b><![CDATA[<i>]]> &#65;</b><c/></a>`);
  assert.equal(root.attrs.k, "1&2");
  assert.equal(root.children[0]!.text, "<i> A");
  for (const broken of ["<a><b></a>", "<a>", "text", "<a></a><"]) assert.throws(() => parseXml(broken), /Invalid XML/);
});

const RSS = `<rss><channel><item><title>Hello</title><link>https://news.test/1</link>
<description>Body</description><pubDate>Tue, 29 Dec 2026 10:00:00 +0100</pubDate></item>
<item><title>No link</title></item></channel></rss>`;
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom</title>
<link href="https://news.test/2"/><summary>S</summary><updated>2026-12-29T10:00:00Z</updated></entry></feed>`;

let server: Server;
let base = "";
const hits: string[] = [];
const REDIRECTS: Record<string, string> = {
  "/local": "http://127.0.0.1:1/x", "/private": "http://10.0.0.1/x", "/link-local": "http://169.254.169.254/x",
  "/file": "file:///etc/passwd", "/public": "/feed", "/loop": "/loop",
};

before(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? "";
    hits.push(path);
    const location = REDIRECTS[path];
    if (location) return void response.writeHead(302, { location }).end();
    if (path === "/big") return void response.end("x".repeat(5000));
    if (path === "/slow") return void response.write("<rss>");
    return void response.end(path === "/atom" ? ATOM : RSS);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test("RSS and Atom items from a feed on the local network", async () => {
  assert.deepEqual(await fetchFeed(`${base}/feed`, "Mine"), [{
    headline: "Hello", summary: "Body", url: "https://news.test/1", published_at: "2026-12-29T09:00:00Z",
    source: "Mine",
  }]);
  assert.equal((await fetchFeed(`${base}/atom`, "Mine"))[0]!.url, "https://news.test/2");
});

test("a redirect to a local, private, link-local or file address is refused", async () => {
  for (const path of ["/local", "/private", "/link-local", "/file"]) {
    hits.length = 0;
    await assert.rejects(fetchFeed(base + path, "x"), /redirect/);
    assert.deepEqual(hits, [path]);
  }
});

test("a redirect to a public address is followed, endless redirects stop", async () => {
  assert.equal((await fetchFeed(`${base}/public`, "x", { isPublic: async () => true })).length, 1);
  await assert.rejects(fetchFeed(`${base}/loop`, "x", { isPublic: async () => true }), /redirect/);
});

test("an oversized or too slow feed is refused", async () => {
  await assert.rejects(fetchFeed(`${base}/big`, "x", { maxBytes: 1000 }), /maximum size/);
  await assert.rejects(fetchFeed(`${base}/slow`, "x", { timeoutMs: 100 }), /timeout/i);
  await assert.rejects(fetchFeed("file:///etc/passwd", "x"), /scheme/);
});
