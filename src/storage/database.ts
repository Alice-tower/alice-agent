import { DatabaseSync } from "node:sqlite";
import type { ContextCatalogStore } from "../context/index.ts";
import type { ScheduledTaskStore } from "../scheduled-tasks/index.ts";
import { SqliteChatEvents } from "./chat-events.ts";
import { migrateHistorySettings, migrateSystemPrompts, SqliteContextCatalogStore } from "./context-catalog.ts";
import type { ChatStore, PersistentChatStore } from "./contracts.ts";
import { createModelRequestTables, migrateModelRequests } from "./model-requests.ts";
import { migrateScheduledInputSource } from "./scheduled-source-migration.ts";
import { createScheduledTaskTables, SqliteScheduledTaskStore } from "./scheduled-tasks.ts";
import { SqliteChatStore } from "./sqlite.ts";

const historySettingsSchemaVersion = 15;
const schemaVersion = historySettingsSchemaVersion;
const userImageSchemaVersion = 14;
const requestDetailsSchemaVersion = 13;
const chatSchemaVersion = 5;
const firstCatalogSchemaVersion = 6;
const phasedCatalogSchemaVersion = 7;
const contextCatalogSchemaVersion = 8;
const modelRequestsSchemaVersion = 9;
const scheduledTasksSchemaVersion = 10;
const scheduledSourceSchemaVersion = 11;
const systemPromptsSchemaVersion = 12;
const chatEventFields = `
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  turn INTEGER CHECK (turn > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  tool_name TEXT,
  text TEXT,
  payload_json TEXT CHECK (json_valid(payload_json) OR payload_json IS NULL),
  extra_json TEXT CHECK (extra_json IS NULL OR json_type(extra_json) = 'object'),
  CHECK (
    (direction = 'input' AND kind IN ('user_message', 'tool_result')) OR
    (direction = 'output' AND kind IN ('assistant_reasoning', 'assistant_text', 'tool_call'))
  ),
  CHECK (kind = 'user_message' OR (run_id IS NOT NULL AND turn IS NOT NULL)),
  CHECK (request_id IS NULL OR kind = 'user_message'),
  CHECK (kind != 'tool_result' OR ref_event_id IS NOT NULL),
  CHECK (kind != 'tool_call' OR tool_name IS NOT NULL),
  CHECK (started_at IS NULL OR kind = 'tool_call'),
  CHECK (finished_at IS NULL OR kind IN ('user_message', 'tool_call'))
`;
const runStatusField = "run_status TEXT NOT NULL CHECK (run_status IN ('idle', 'running', 'cancelling'))";
const activeRunCheck = "CHECK ((run_status = 'idle') = (active_run_id IS NULL))";

function supportedVersion(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version !== 0 && version !== chatSchemaVersion && version !== firstCatalogSchemaVersion
    && version !== phasedCatalogSchemaVersion && version !== contextCatalogSchemaVersion
    && version !== modelRequestsSchemaVersion && version !== scheduledTasksSchemaVersion
    && version !== scheduledSourceSchemaVersion && version !== systemPromptsSchemaVersion
    && version !== requestDetailsSchemaVersion && version !== userImageSchemaVersion && version !== schemaVersion) {
    throw new Error("Unsupported database version; refusing to modify user data.");
  }
  return version;
}

function initialize(db: DatabaseSync): void {
  supportedVersion(db);
  // Take ownership before changing the schema or letting either service recover runs.
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL;");
  db.exec("BEGIN EXCLUSIVE");
  try {
    const version = supportedVersion(db);
    if (version === 0) db.exec(`
        CREATE TABLE session_chat_state (
          session_id TEXT PRIMARY KEY NOT NULL,
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          ${runStatusField},
          active_run_id INTEGER,
          ${activeRunCheck},
          FOREIGN KEY (session_id, active_run_id) REFERENCES session_chat_events(session_id, id)
        );
        CREATE INDEX session_chat_state_updated ON session_chat_state(updated_at DESC, session_id);
        CREATE INDEX session_chat_state_active ON session_chat_state(active_run_id) WHERE active_run_id IS NOT NULL;
        CREATE TABLE session_chat_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES session_chat_state(session_id),
          run_id INTEGER,
          ref_event_id INTEGER,
          request_id TEXT,
          ${chatEventFields},
          UNIQUE (session_id, id),
          UNIQUE (session_id, request_id),
          FOREIGN KEY (session_id, run_id) REFERENCES session_chat_events(session_id, id),
          FOREIGN KEY (session_id, ref_event_id) REFERENCES session_chat_events(session_id, id)
        );
        CREATE INDEX session_chat_events_run_order ON session_chat_events(session_id, run_id, id);
        CREATE INDEX session_chat_events_kind_time ON session_chat_events(session_id, kind, created_at);
        CREATE INDEX session_chat_events_reference ON session_chat_events(session_id, ref_event_id);
        CREATE TABLE persistent_chat_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id INTEGER REFERENCES persistent_chat_events(id),
          ref_event_id INTEGER REFERENCES persistent_chat_events(id),
          request_id TEXT UNIQUE,
          ${chatEventFields}
        );
        CREATE INDEX persistent_chat_events_run_order ON persistent_chat_events(run_id, id);
        CREATE INDEX persistent_chat_events_kind_time ON persistent_chat_events(kind, created_at);
        CREATE INDEX persistent_chat_events_reference ON persistent_chat_events(ref_event_id);
        CREATE TABLE persistent_chat_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          ${runStatusField},
          active_run_id INTEGER REFERENCES persistent_chat_events(id),
          updated_at INTEGER NOT NULL,
          ${activeRunCheck}
        );
        INSERT INTO persistent_chat_state (id, run_status, updated_at) VALUES (1, 'idle', 0);
    `);
    if (version < contextCatalogSchemaVersion) {
      const hasLegacyCatalog = version === firstCatalogSchemaVersion || version === phasedCatalogSchemaVersion;
      if (hasLegacyCatalog) db.exec("ALTER TABLE context_items RENAME TO legacy_context_items");
      db.exec(`
        CREATE TABLE context_items (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('system-prompt', 'conversation-history', 'user-prefix', 'tool')),
          config_type TEXT NOT NULL CHECK (config_type IN ('boolean', 'integer', 'string')),
          display_name TEXT NOT NULL,
          sort_order INTEGER NOT NULL
        ) STRICT;
      `);
      if (hasLegacyCatalog) db.exec(`
        INSERT INTO context_items (id, kind, config_type, display_name, sort_order)
          SELECT id, CASE
            WHEN kind = 'tool' THEN 'tool'
            WHEN id = 'rule.history' THEN 'conversation-history'
            WHEN kind IN ('rule', 'run-rule', 'inference-rule') THEN 'system-prompt'
            ELSE kind
          END, 'boolean', display_name, sort_order
          FROM legacy_context_items;
        DROP TABLE legacy_context_items;
      `);
    }
    if (version < scheduledTasksSchemaVersion) createScheduledTaskTables(db);
    if (version === scheduledTasksSchemaVersion) migrateScheduledInputSource(db);
    if (version <= scheduledSourceSchemaVersion) migrateSystemPrompts(db);
    if (version < historySettingsSchemaVersion) migrateHistorySettings(db);
    if (version < modelRequestsSchemaVersion) createModelRequestTables(db);
    else if (version <= systemPromptsSchemaVersion) migrateModelRequests(db);
    db.exec("UPDATE model_request_records SET status='interrupted' WHERE status='running'");
    if (version < schemaVersion) db.exec(`PRAGMA user_version=${schemaVersion}`);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openSqliteStorage(path: string): {
  chat: ChatStore;
  persistentChat: PersistentChatStore;
  contextCatalog: ContextCatalogStore;
  scheduledTasks: ScheduledTaskStore;
  close(): void;
} {
  const db = new DatabaseSync(path);
  try {
    initialize(db);
    return {
      chat: new SqliteChatStore(db),
      persistentChat: new SqliteChatEvents(db),
      contextCatalog: new SqliteContextCatalogStore(db),
      scheduledTasks: new SqliteScheduledTaskStore(db),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
