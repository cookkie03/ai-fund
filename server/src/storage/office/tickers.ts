/** Per-ticker state, dossier sections, watchlist and flags. */
import { systemClock, toIso } from "../../clock.ts";
import type { OfficeDb } from "../office-db.ts";
import { jsonText } from "./json-text.ts";

export type TickerStateRow = { ticker: string; state_json: string; updated_ts: string };
export type WatchlistRow = { ticker: string; added_ts: string; note: string; added_by: string };
export type DossierVersionRow = {
  ticker: string;
  version: number;
  ts: string;
  author: string;
  sections_json: string;
  document_json: string;
};

/** Replaces the stored state of a ticker. */
export function setTickerState(db: OfficeDb, entry: { ticker: string; state: object | string; updatedTs?: string }): void {
  db.run(
    "INSERT INTO ticker_state (ticker, state_json, updated_ts) VALUES (?, ?, ?) " +
      "ON CONFLICT(ticker) DO UPDATE SET state_json = excluded.state_json, updated_ts = excluded.updated_ts",
    entry.ticker, jsonText(entry.state), entry.updatedTs ?? toIso(systemClock()),
  );
}

/** The state row of a ticker, or `null`. */
export function getTickerState(db: OfficeDb, ticker: string): TickerStateRow | null {
  return db.get<TickerStateRow>("SELECT * FROM ticker_state WHERE ticker = ?", ticker) ?? null;
}

/** The document of a state row: `null` when there is none, an error when it is malformed. */
export function parseStateJson(row: { state_json: string | null } | null | undefined): any {
  return row?.state_json ? JSON.parse(row.state_json) : null;
}

/** Writes one section of a ticker's dossier as a new version and returns its number. */
export function writeDossierSection(db: OfficeDb, write: {
  ticker: string;
  section: string;
  value: unknown;
  author: string;
  ts: string;
}): number {
  const { section, author, ts } = write;
  const ticker = write.ticker.toUpperCase().trim();
  return db.transaction(() => {
    const row = db.get<{ version: number; document_json: string }>(
      "SELECT version, document_json FROM dossier_versions WHERE ticker = ? ORDER BY version DESC LIMIT 1", ticker,
    );
    const document = row ? JSON.parse(row.document_json) : { ticker, desks: [] };
    let value = write.value;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      value = { author, ts, reference_date: ts.slice(0, 10), confidence: null, status: "active", ...value };
    }
    if (["notes", "lessons", "decisions"].includes(section)) {
      (document[section] ??= []).push(value);
    } else if (section === "desks") {
      document.desks = document.desks.filter((desk: { agent: string }) => desk.agent !== author);
      document.desks.push(value);
    } else {
      document[section] = value;
    }
    const version = row ? row.version + 1 : 1;
    Object.assign(document, { version, updated_ts: ts, updated_by: author });
    db.run(
      "INSERT INTO dossier_versions VALUES (?, ?, ?, ?, ?, ?)",
      ticker, version, ts, author, JSON.stringify([section]), JSON.stringify(document),
    );
    db.eventLog?.append({
      type: "dossier.updated",
      subject: ticker,
      payload: { ticker, version, sections: [section] },
      actor: author,
    });
    return version;
  });
}

/** Adds a ticker to the watchlist, or rewrites its note and author. */
export function addWatchlist(db: OfficeDb, entry: {
  ticker: string;
  note?: string;
  addedTs?: string;
  addedBy?: string;
}): void {
  db.run(
    "INSERT INTO watchlist (ticker, added_ts, note, added_by) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(ticker) DO UPDATE SET note = excluded.note, added_by = excluded.added_by, " +
      "added_ts = excluded.added_ts",
    entry.ticker, entry.addedTs ?? toIso(systemClock()), entry.note ?? "", entry.addedBy ?? "unknown",
  );
}

/** Removes a ticker; false when it was not there. */
export function removeWatchlist(db: OfficeDb, ticker: string): boolean {
  return db.run("DELETE FROM watchlist WHERE ticker = ?", ticker).changes > 0;
}

/** The watchlist in alphabetical order. */
export function listWatchlist(db: OfficeDb): WatchlistRow[] {
  return db.all<WatchlistRow>("SELECT * FROM watchlist ORDER BY ticker");
}

/** Stores a key/value flag. */
export function setFlag(db: OfficeDb, flag: { key: string; value?: string; ts?: string }): void {
  db.run(
    "INSERT INTO briefing_state (key, value, updated_ts) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts",
    flag.key, flag.value ?? "1", flag.ts ?? toIso(systemClock()),
  );
}

/** The value of a flag, or `null`. */
export function getFlag(db: OfficeDb, key: string): string | null {
  return db.get<{ value: string }>("SELECT value FROM briefing_state WHERE key = ?", key)?.value ?? null;
}
