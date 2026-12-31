/** The commands about news: forwarding an item to an agent and looking after the sources. */
import { z } from "zod";
import { toIso } from "../../clock.ts";
import { appendMessage, getAgent, getOrCreateChat } from "../../storage/office/agents.ts";
import { addNewsSource, logNewsUsage, removeNewsSource, setNewsSourceEnabled } from "../../storage/office/news.ts";
import { done, external, id, local, refused, type CommandTable } from "./types.ts";

const forward = local(
  "ForwardNews",
  z.strictObject({ news_id: id, to: z.object({ agent: z.string().optional(), ticker: z.string().optional() }), note: z.string().default("") }),
  (context, input, { actor }) => {
    const { db } = context;
    return db.transaction(() => {
      const news = db.get("SELECT * FROM news WHERE id = ?", input.news_id);
      if (!news) return refused("News item not found");
      const { agent: named, ticker } = input.to;
      let agent: string;
      let topic: string;
      if (named) {
        agent = named;
        topic = "direct";
      } else if (ticker) {
        topic = ticker.toUpperCase().trim();
        agent = getAgent(db, `ticker:${topic}`) ? `ticker:${topic}` : "portfolio_manager";
      } else {
        return refused("Invalid 'to' destination spec");
      }
      const chatId = getOrCreateChat(db, agent, topic);
      const note = input.note ? `\nNote: ${input.note}` : "";
      const body = `[Forwarded by the user] **${news.headline}**\nSource: ${news.source} | ${news.url || "N/A"}${note}`;
      const messageId = appendMessage(db, {
        chatId, author: actor, text: body, kind: "original", ts: toIso(context.clock()),
      });
      logNewsUsage(db, { newsId: input.news_id, agent, kind: "forwarded", chatId, note: input.note });
      return done({ message_id: messageId, chat_id: chatId });
    });
  },
);

const addSource = local(
  "AddNewsSource",
  z.strictObject({ provider: z.string().default("rss"), name: z.string(), url: z.string() }),
  (context, input) => done({ source_id: addNewsSource(context.db, input) }),
);

/** Answers a change to a news source: refused when there is no such source. */
const found = (success: boolean) => (success ? done({}) : refused("Source not found"));

const setEnabled = local(
  "SetNewsSourceEnabled",
  z.strictObject({ source_id: id, enabled: z.union([z.boolean(), z.literal(0), z.literal(1)]) }),
  (context, input) => found(setNewsSourceEnabled(context.db, input.source_id, Number(input.enabled))),
);

const removeSource = local(
  "RemoveNewsSource",
  z.strictObject({ source_id: id }),
  (context, input) => found(removeNewsSource(context.db, input.source_id)),
);

// Every enabled source is fetched, whichever one was asked for.
const refresh = external("RefreshNews", z.strictObject({ source_id: z.int().nullish() }), async (context) => {
  await context.refreshNews();
  return done({ refreshed: true });
});

export const newsCommands = {
  forward_news: forward,
  add_news_source: addSource,
  set_news_source_enabled: setEnabled,
  remove_news_source: removeSource,
  refresh_news: refresh,
} satisfies CommandTable;
