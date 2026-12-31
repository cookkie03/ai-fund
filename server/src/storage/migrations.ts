/** Append-only schema migrations of the office database; never edit an applied entry. */
import { systemClock, toIso } from "../clock.ts";
import { errorText } from "../log.ts";
import type { Database } from "./database.ts";

export type Migration = { version: number; name: string; sql: string };

/** Every migration in order. Names and SQL text are stored in existing databases. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "001_core_tables",
    sql: `
        -- Agents & Chats
        CREATE TABLE IF NOT EXISTS agents (
            name TEXT PRIMARY KEY,
            role TEXT NOT NULL,
            config_json TEXT NOT NULL DEFAULT '{}',
            prompt_hash TEXT
        );

        CREATE TABLE IF NOT EXISTS chats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent TEXT NOT NULL,
            topic TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (agent) REFERENCES agents(name) ON DELETE CASCADE,
            UNIQUE(agent, topic)
        );

        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id INTEGER NOT NULL,
            author TEXT NOT NULL,
            ts TEXT NOT NULL,
            text TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('original', 'summary')),
            cycle_id INTEGER,
            FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, ts);

        -- Work: Scheduled tasks, cycles, ticker_state, watchlist
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent TEXT NOT NULL,
            chat TEXT NOT NULL,
            when_ts TEXT NOT NULL,
            source TEXT NOT NULL,
            reason TEXT NOT NULL,
            data_json TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL
                CHECK (status IN ('pending', 'delivered', 'merged', 'failed', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_ts TEXT,
            merged_into INTEGER,
            FOREIGN KEY (merged_into) REFERENCES scheduled_tasks(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(status, when_ts);

        CREATE TABLE IF NOT EXISTS cycles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticker TEXT NOT NULL,
            status TEXT NOT NULL,
            opened_ts TEXT NOT NULL,
            closed_ts TEXT,
            outcome TEXT,
            budget_used_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_cycles_ticker ON cycles(ticker, status);

        CREATE TABLE IF NOT EXISTS ticker_state (
            ticker TEXT PRIMARY KEY,
            state_json TEXT NOT NULL DEFAULT '{}',
            updated_ts TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS watchlist (
            ticker TEXT PRIMARY KEY,
            added_ts TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT ''
        );

        -- Orders, Trades, Portfolio
        CREATE TABLE IF NOT EXISTS orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticker TEXT NOT NULL,
            side TEXT NOT NULL,
            draft_json TEXT NOT NULL,
            draft_hash TEXT NOT NULL,
            approval_status TEXT NOT NULL
                CHECK (
                    approval_status IN ('auto', 'pending', 'approved', 'rejected', 'expired')
                ),
            client_order_id TEXT NOT NULL UNIQUE,
            broker_order_id TEXT,
            status TEXT NOT NULL,
            created_ts TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_orders_client_id ON orders(client_order_id);

        CREATE TABLE IF NOT EXISTS order_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id INTEGER NOT NULL,
            ts TEXT NOT NULL,
            event TEXT NOT NULL,
            detail_json TEXT NOT NULL DEFAULT '{}',
            FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS trades (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticker TEXT NOT NULL,
            entry_order_id INTEGER NOT NULL,
            opened_ts TEXT NOT NULL,
            closed_ts TEXT,
            exit_reason TEXT
                CHECK (exit_reason IS NULL OR exit_reason IN ('tp', 'sl', 'pm_sell', 'expired', 'reconciled_unknown')),
            entry_price REAL NOT NULL,
            exit_price REAL,
            qty REAL NOT NULL,
            events_json TEXT NOT NULL DEFAULT '[]',
            FOREIGN KEY (entry_order_id) REFERENCES orders(id)
        );

        CREATE TABLE IF NOT EXISTS portfolio_snapshots (
            ts TEXT PRIMARY KEY,
            equity REAL NOT NULL,
            cash REAL NOT NULL,
            positions_json TEXT NOT NULL DEFAULT '[]'
        );

        -- Registry & Blobs
        CREATE TABLE IF NOT EXISTS blobs (
            hash TEXT PRIMARY KEY,
            compressed BLOB NOT NULL
        );

        CREATE TABLE IF NOT EXISTS llm_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            agent TEXT NOT NULL,
            chat_id INTEGER,
            model TEXT NOT NULL,
            prompt_hash TEXT,
            tokens_in INTEGER NOT NULL DEFAULT 0,
            tokens_out INTEGER NOT NULL DEFAULT 0,
            cost REAL NOT NULL DEFAULT 0.0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            prompt_blob TEXT,
            response_blob TEXT,
            FOREIGN KEY (prompt_blob) REFERENCES blobs(hash),
            FOREIGN KEY (response_blob) REFERENCES blobs(hash)
        );
        CREATE INDEX IF NOT EXISTS idx_llm_calls_agent_ts ON llm_calls(agent, ts);

        CREATE TABLE IF NOT EXISTS tool_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            agent TEXT NOT NULL,
            chat_id INTEGER,
            tool TEXT NOT NULL,
            params_json TEXT NOT NULL DEFAULT '{}',
            result_json TEXT NOT NULL DEFAULT '{}',
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tool_calls_agent_ts ON tool_calls(agent, ts);

        CREATE TABLE IF NOT EXISTS cli_commands (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            command TEXT NOT NULL,
            args_json TEXT NOT NULL DEFAULT '{}'
        );

        CREATE TABLE IF NOT EXISTS inbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            kind TEXT NOT NULL,
            text TEXT NOT NULL,
            read INTEGER NOT NULL DEFAULT 0
        );

        -- Financial Data
        CREATE TABLE IF NOT EXISTS securities (
            symbol TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            sector TEXT,
            industry TEXT
        );

        CREATE TABLE IF NOT EXISTS prices_ohlcv (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            ts TEXT NOT NULL,
            interval TEXT NOT NULL,
            o REAL NOT NULL,
            h REAL NOT NULL,
            l REAL NOT NULL,
            c REAL NOT NULL,
            v REAL NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            UNIQUE(symbol, ts, interval)
        );
        CREATE INDEX IF NOT EXISTS idx_prices_lookup ON prices_ohlcv(symbol, interval, ts);

        CREATE TABLE IF NOT EXISTS fundamentals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, source, fetched_at)
        );

        CREATE TABLE IF NOT EXISTS ratios (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, source, fetched_at)
        );

        CREATE TABLE IF NOT EXISTS earnings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            date TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, date, source)
        );

        CREATE TABLE IF NOT EXISTS ratings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, source, fetched_at)
        );

        CREATE TABLE IF NOT EXISTS insider (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            transaction_date TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, transaction_date, source, fetched_at)
        );

        CREATE TABLE IF NOT EXISTS news (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT,
            headline TEXT NOT NULL,
            summary TEXT,
            full_text TEXT,
            published_at TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            UNIQUE(symbol, published_at, headline)
        );

        CREATE TABLE IF NOT EXISTS macro_series (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id TEXT NOT NULL,
            ts TEXT NOT NULL,
            value REAL NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            UNIQUE(series_id, ts)
        );

        CREATE TABLE IF NOT EXISTS econ_calendar (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL,
            event_name TEXT NOT NULL,
            event_ts TEXT NOT NULL,
            impact TEXT,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL DEFAULT '{}',
            UNIQUE(event_id, source)
        );

        CREATE TABLE IF NOT EXISTS sector_performance (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sector TEXT NOT NULL,
            ts TEXT NOT NULL,
            perf_json TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            UNIQUE(sector, ts, source)
        );
        `,
  },
  {
    version: 2,
    name: "002_events_table",
    sql: `
        CREATE TABLE IF NOT EXISTS events (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            ts         TEXT NOT NULL,
            type       TEXT NOT NULL,
            actor      TEXT NOT NULL,
            subject    TEXT,
            command_id TEXT,
            payload    TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_type_ts ON events(type, ts);
        CREATE UNIQUE INDEX IF NOT EXISTS events_command_once ON events(command_id)
            WHERE command_id IS NOT NULL AND type = 'command.accepted';
        `,
  },
  {
    version: 3,
    name: "003_reconciled_unknown_exit_reason",
    sql: `
        PRAGMA foreign_keys = OFF;
        CREATE TABLE IF NOT EXISTS trades_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ticker TEXT NOT NULL,
            entry_order_id INTEGER NOT NULL,
            opened_ts TEXT NOT NULL,
            closed_ts TEXT,
            exit_reason TEXT
                CHECK (exit_reason IS NULL OR exit_reason IN ('tp', 'sl', 'pm_sell', 'expired', 'reconciled_unknown')),
            entry_price REAL NOT NULL,
            exit_price REAL,
            qty REAL NOT NULL,
            events_json TEXT NOT NULL DEFAULT '[]',
            FOREIGN KEY (entry_order_id) REFERENCES orders(id)
        );
        INSERT INTO trades_new SELECT id, ticker, entry_order_id, opened_ts, closed_ts, exit_reason, entry_price, exit_price, qty, events_json FROM trades;
        DROP TABLE trades;
        ALTER TABLE trades_new RENAME TO trades;
        PRAGMA foreign_keys = ON;
        `,
  },
  {
    version: 4,
    name: "004_watchlist_author",
    sql: `ALTER TABLE watchlist ADD COLUMN added_by TEXT NOT NULL DEFAULT 'unknown';`,
  },
  {
    version: 5,
    name: "005_chart_annotations",
    sql: `
        CREATE TABLE chart_annotations (
            id TEXT PRIMARY KEY, ticker TEXT NOT NULL, timeframe TEXT,
            drawing_json TEXT NOT NULL, author TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'struck')),
            struck_by TEXT, struck_at TEXT
        );
        CREATE INDEX chart_annotations_ticker ON chart_annotations(ticker, status);
    `,
  },
  {
    version: 6,
    name: "006_cockpit_office_backend",
    sql: `
        ALTER TABLE agents ADD COLUMN status TEXT NOT NULL DEFAULT 'idle';
        ALTER TABLE agents ADD COLUMN current_task_json TEXT;
        ALTER TABLE agents ADD COLUMN last_activity_ts TEXT;

        ALTER TABLE tool_calls ADD COLUMN duration_ms INTEGER;
        ALTER TABLE tool_calls ADD COLUMN cycle_id INTEGER;
        ALTER TABLE tool_calls ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_tool_calls_cycle ON tool_calls(cycle_id);
        `,
  },
  {
    version: 7,
    name: "007_portfolio_backend",
    sql: `
        CREATE TABLE IF NOT EXISTS risk_limits_versions (
            version INTEGER PRIMARY KEY,
            ts TEXT NOT NULL,
            actor TEXT NOT NULL,
            reason TEXT NOT NULL,
            before_json TEXT NOT NULL,
            after_json TEXT NOT NULL
        );
        ALTER TABLE trades ADD COLUMN stop_price REAL;
        ALTER TABLE trades ADD COLUMN target_price REAL;
        ALTER TABLE trades ADD COLUMN initial_stop REAL;
        ALTER TABLE trades ADD COLUMN proposed_by TEXT;
        ALTER TABLE trades ADD COLUMN closed_qty REAL NOT NULL DEFAULT 0;
        ALTER TABLE trades ADD COLUMN realized_pnl REAL;
        `,
  },
  {
    version: 8,
    name: "008_ticker_dossier_versions",
    sql: `
        CREATE TABLE dossier_versions (
            ticker TEXT NOT NULL, version INTEGER NOT NULL, ts TEXT NOT NULL,
            author TEXT NOT NULL, sections_json TEXT NOT NULL, document_json TEXT NOT NULL,
            PRIMARY KEY (ticker, version)
        );
        CREATE TABLE proposals (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ticker TEXT NOT NULL, agent TEXT NOT NULL,
            status TEXT NOT NULL, direction TEXT NOT NULL, conviction REAL NOT NULL,
            sizing_fraction REAL, risk_reward REAL, submitted_ts TEXT NOT NULL,
            decided_ts TEXT, decided_by TEXT, reason TEXT NOT NULL, cycle_id INTEGER
        );
        `,
  },
  {
    version: 9,
    name: "009_configurazioni_backend",
    sql: `
        CREATE TABLE IF NOT EXISTS settings_versions (
            version INTEGER PRIMARY KEY,
            ts TEXT NOT NULL,
            actor TEXT NOT NULL,
            reason TEXT NOT NULL,
            before_json TEXT NOT NULL,
            after_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS prompt_versions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent TEXT NOT NULL,
            version INTEGER NOT NULL,
            ts TEXT NOT NULL,
            actor TEXT NOT NULL,
            reason TEXT NOT NULL,
            text TEXT NOT NULL,
            chars INTEGER NOT NULL,
            UNIQUE(agent, version)
        );
        CREATE TABLE IF NOT EXISTS backup_records (
            name TEXT PRIMARY KEY,
            ts TEXT NOT NULL,
            size_bytes INTEGER NOT NULL
        );
        `,
  },
  {
    version: 10,
    name: "010_notizie_backend",
    sql: `
        CREATE TABLE IF NOT EXISTS news_sources (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider TEXT NOT NULL,
            name TEXT NOT NULL,
            url TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'ok',
            last_fetch_ts TEXT,
            last_error TEXT
        );

        ALTER TABLE news ADD COLUMN url TEXT;
        ALTER TABLE news ADD COLUMN source_id INTEGER;
        ALTER TABLE news ADD COLUMN provider TEXT NOT NULL DEFAULT 'alpaca';
        ALTER TABLE news ADD COLUMN published_ts TEXT;
        ALTER TABLE news ADD COLUMN fetched_ts TEXT;
        ALTER TABLE news ADD COLUMN tickers_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE news ADD COLUMN themes_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE news ADD COLUMN image_url TEXT;
        ALTER TABLE news ADD COLUMN has_full_text INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE IF NOT EXISTS news_usage (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            news_id INTEGER NOT NULL,
            agent TEXT,
            kind TEXT NOT NULL CHECK (kind IN ('read', 'cited', 'forwarded')),
            ts TEXT NOT NULL,
            cycle_id INTEGER,
            chat_id INTEGER,
            tool_call_id INTEGER,
            topic TEXT,
            note TEXT,
            FOREIGN KEY (news_id) REFERENCES news(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_news_usage_news ON news_usage(news_id);

        CREATE TABLE IF NOT EXISTS calendar_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL CHECK (kind IN ('macro', 'earnings')),
            ts TEXT NOT NULL,
            title TEXT NOT NULL,
            country TEXT,
            ticker TEXT,
            importance TEXT CHECK (importance IN ('low', 'medium', 'high')),
            actual REAL,
            forecast REAL,
            previous REAL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            UNIQUE(kind, ts, title, ticker)
        );
        CREATE INDEX IF NOT EXISTS idx_calendar_ts ON calendar_events(ts);
        `,
  },
  {
    version: 11,
    name: "011_bridge_and_briefing",
    sql: `
        CREATE TABLE IF NOT EXISTS bridge_conversations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            created_ts TEXT NOT NULL,
            updated_ts TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle', 'thinking')),
            archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_bridge_conversations_updated ON bridge_conversations(updated_ts DESC);
        CREATE INDEX IF NOT EXISTS idx_bridge_conversations_archived ON bridge_conversations(archived);

        CREATE TABLE IF NOT EXISTS bridge_actions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id INTEGER NOT NULL REFERENCES bridge_conversations(id) ON DELETE CASCADE,
            command TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            summary TEXT NOT NULL,
            capital INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'dismissed', 'executed', 'failed')),
            preview_json TEXT,
            result_reasons_json TEXT NOT NULL DEFAULT '[]',
            decided_ts TEXT,
            decided_by TEXT,
            created_ts TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bridge_actions_conv ON bridge_actions(conversation_id, status);
        CREATE INDEX IF NOT EXISTS idx_bridge_actions_status ON bridge_actions(status);

        CREATE TABLE IF NOT EXISTS bridge_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id INTEGER NOT NULL REFERENCES bridge_conversations(id) ON DELETE CASCADE,
            author TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('text', 'agent_relay', 'action', 'error')),
            text TEXT NOT NULL,
            ts TEXT NOT NULL,
            context_json TEXT,
            refs_json TEXT,
            action_id INTEGER REFERENCES bridge_actions(id)
        );
        CREATE INDEX IF NOT EXISTS idx_bridge_messages_conv ON bridge_messages(conversation_id, id ASC);

        CREATE TABLE IF NOT EXISTS bridge_relay_subscriptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent TEXT NOT NULL,
            topic TEXT NOT NULL,
            conversation_id INTEGER NOT NULL REFERENCES bridge_conversations(id) ON DELETE CASCADE,
            created_ts TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bridge_relay ON bridge_relay_subscriptions(agent, topic);

        CREATE TABLE IF NOT EXISTS briefing_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_ts TEXT NOT NULL
        );
        `,
  },
  // Recreates the tables of 009 for databases that had an earlier migration with that number and skipped it.
  {
    version: 12,
    name: "012_configurazioni_repair",
    sql: `
        CREATE TABLE IF NOT EXISTS settings_versions (
            version INTEGER PRIMARY KEY,
            ts TEXT NOT NULL,
            actor TEXT NOT NULL,
            reason TEXT NOT NULL,
            before_json TEXT NOT NULL,
            after_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS prompt_versions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent TEXT NOT NULL,
            version INTEGER NOT NULL,
            ts TEXT NOT NULL,
            actor TEXT NOT NULL,
            reason TEXT NOT NULL,
            text TEXT NOT NULL,
            chars INTEGER NOT NULL,
            UNIQUE(agent, version)
        );
        CREATE TABLE IF NOT EXISTS backup_records (
            name TEXT PRIMARY KEY,
            ts TEXT NOT NULL,
            size_bytes INTEGER NOT NULL
        );
        `,
  },
  {
    version: 13,
    name: "013_news_url_unique",
    sql: `
        DELETE FROM news
        WHERE url IS NOT NULL
          AND id NOT IN (SELECT MIN(id) FROM news WHERE url IS NOT NULL GROUP BY url);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_news_url_unique
            ON news(url) WHERE url IS NOT NULL;
        `,
  },
  {
    version: 14,
    name: "014_cycle_outcome_auto_deferred",
    sql: `
        UPDATE cycles SET outcome = 'auto_deferred' WHERE outcome = 'rimando';
        `,
  },
  {
    version: 15,
    name: "015_data_cache_deduplication",
    sql: `
        CREATE TABLE insider_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            transaction_date TEXT NOT NULL,
            source TEXT NOT NULL,
            fetched_at TEXT NOT NULL,
            stale INTEGER NOT NULL DEFAULT 0,
            data_json TEXT NOT NULL,
            UNIQUE(symbol, transaction_date, source, data_json)
        );
        INSERT INTO insider_new (symbol, transaction_date, source, fetched_at, stale, data_json)
            SELECT symbol, SUBSTR(transaction_date, 1, 10), source, MAX(fetched_at), MIN(stale), data_json
            FROM insider
            GROUP BY symbol, SUBSTR(transaction_date, 1, 10), source, data_json;
        DROP TABLE insider;
        ALTER TABLE insider_new RENAME TO insider;
        DELETE FROM earnings
            WHERE json_extract(data_json, '$.ts') IS NOT NULL
              AND SUBSTR(json_extract(data_json, '$.ts'), 1, 10) <> date;
        `,
  },
  {
    version: 16,
    name: "016_wrong_bar_times_and_nameless_events",
    sql: `
        DELETE FROM prices_ohlcv WHERE source = 'openbb:yfinance' AND interval GLOB '*[mh]';
        DELETE FROM econ_calendar WHERE event_name = 'Event';
        `,
  },
  // The PM's decision used to overwrite `reason`. The event log tells which proposals were decided that way:
  // only for those the text belongs to the PM.
  {
    version: 17,
    name: "017_order_proposal_and_decision_reason",
    sql: `
        ALTER TABLE orders ADD COLUMN proposal_id INTEGER REFERENCES proposals(id);
        ALTER TABLE proposals ADD COLUMN decision_reason TEXT;
        UPDATE proposals SET decision_reason = reason
            WHERE id IN (SELECT CAST(SUBSTR(subject, LENGTH('proposal:') + 1) AS INTEGER)
                         FROM events WHERE type = 'proposal.decided');
        `,
  },
  // Rows are only added. The exit, the profit and the duration are not copied here: they are in `trades`.
  {
    version: 18,
    name: "018_trade_reviews",
    sql: `
        CREATE TABLE trade_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            trade_id INTEGER NOT NULL REFERENCES trades(id),
            author TEXT NOT NULL,
            version INTEGER NOT NULL,
            ts TEXT NOT NULL,
            decision_quality TEXT NOT NULL CHECK (decision_quality IN ('good', 'mixed', 'poor', 'not_assessable')),
            reasoning TEXT NOT NULL,
            lesson TEXT CHECK (LENGTH(lesson) <= 300),
            evidence_json TEXT NOT NULL,
            UNIQUE (trade_id, author, version)
        );
        `,
  },
  // Nasdaq events were stored one day late and with New York time read as UTC (#164). The next fetch stores
  // them again, and the hourly job schedules the alerts at the right time.
  {
    version: 19,
    name: "019_wrong_nasdaq_calendar_times",
    sql: `
        DELETE FROM econ_calendar WHERE source = 'openbb:nasdaq';
        DELETE FROM calendar_events WHERE kind = 'macro' AND source = 'openbb:nasdaq';
        UPDATE scheduled_tasks SET status = 'cancelled' WHERE source = 'alert_calendar' AND status = 'pending';
        `,
  },
  {
    version: 20,
    name: "020_proposed_entry_of_deferred_buys",
    sql: `ALTER TABLE proposals ADD COLUMN proposed_entry REAL;`,
  },
];

/** Applies the migrations the database does not have yet, each in its own transaction. */
export function migrate(db: Database, migrations: Migration[] = MIGRATIONS): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            )`);
  const applied = new Set(db.all<{ version: number }>("SELECT version FROM schema_version").map((row) => row.version));
  for (const { version, name, sql } of migrations) {
    if (applied.has(version)) continue;
    db.transaction(() => {
      for (const statement of sql.split(";")) runStatement(db, statement.trim());
      db.run(
        "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
        version, name, toIso(systemClock()),
      );
    });
  }
}

/** A column or object that is already there is fine: some development databases have it. */
function runStatement(db: Database, statement: string): void {
  if (!statement) return;
  try {
    db.exec(statement);
  } catch (error) {
    if (!/duplicate column name|already exists/i.test(errorText(error))) throw error;
  }
}
