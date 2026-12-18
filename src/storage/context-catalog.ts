import type { DatabaseSync } from "node:sqlite";
import { ContextCatalogItemSchema } from "../api/contracts.ts";
import { initialSystemPrompt } from "../context/index.ts";
import type { ContextCatalogItem, ContextCatalogStore } from "../context/index.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

type Prompt = Extract<ContextCatalogItem, { kind: "system-prompt" }>;

export function migrateSystemPrompts(db: DatabaseSync) {
  // Old code-defined rules have no editable body. Only the base prompt becomes a live prompt.
  db.exec("ALTER TABLE context_items ADD COLUMN content TEXT CHECK (content IS NULL OR kind = 'system-prompt')");
  const { id, displayName, sortOrder, content } = initialSystemPrompt;
  db.prepare(`
    INSERT INTO context_items (id, kind, config_type, display_name, sort_order, content)
    VALUES (?, 'system-prompt', 'boolean', ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET content = excluded.content, config_type = excluded.config_type
  `).run(id, displayName, sortOrder, content);
}

export function migrateHistorySettings(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_history (
      id INTEGER PRIMARY KEY CHECK (id=1), display_name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO context_history (id, display_name)
      SELECT 1, COALESCE((SELECT display_name FROM context_items WHERE id='rule.history'), '会话历史');
    ALTER TABLE context_items RENAME TO sortable_items_legacy;
    CREATE TABLE context_items (
      id TEXT PRIMARY KEY NOT NULL CHECK (id != 'rule.history'),
      kind TEXT NOT NULL CHECK (kind IN ('system-prompt', 'user-prefix', 'tool')),
      config_type TEXT NOT NULL CHECK (config_type IN ('boolean', 'integer', 'string')),
      display_name TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      content TEXT CHECK (content IS NULL OR kind = 'system-prompt')
    ) STRICT;
    INSERT INTO context_items (id, kind, config_type, display_name, sort_order, content)
      SELECT id, kind, config_type, display_name, sort_order, content FROM sortable_items_legacy WHERE id!='rule.history';
    DROP TABLE sortable_items_legacy;
  `);
}

export class SqliteContextCatalogStore implements ContextCatalogStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  initialize(items: readonly Exclude<ContextCatalogItem, Prompt>[]): ContextCatalogItem[] {
    const insert = this.#db.prepare(`
      INSERT INTO context_items (id, kind, config_type, display_name, sort_order) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET config_type = excluded.config_type
        WHERE context_items.kind = excluded.kind AND context_items.config_type != excluded.config_type
    `);
    return writeTransaction(this.#db, () => {
      for (const item of items) if (item.kind !== "conversation-history") insert.run(item.id, item.kind, item.configType, item.displayName, item.sortOrder);
      const result = this.#db.prepare(`
        SELECT id, kind, config_type AS configType, CAST(display_name AS BLOB) AS displayName, sort_order AS sortOrder,
          CAST(content AS BLOB) AS content
        FROM context_items WHERE kind != 'system-prompt' OR content IS NOT NULL ORDER BY kind, sort_order, id
      `).all().map(({ displayName, content, ...row }) => ContextCatalogItemSchema.parse({
        ...row, displayName: SqliteTextSchema.parse(displayName),
        ...(content !== null && { content: SqliteTextSchema.parse(content) }),
      }));
      const history = items.find(item => item.kind === "conversation-history");
      if (history) {
        const row = this.#db.prepare("SELECT CAST(display_name AS BLOB) AS display_name FROM context_history WHERE id=1").get();
        result.unshift(ContextCatalogItemSchema.parse({ ...history, displayName: SqliteTextSchema.parse(row?.display_name) }));
      }
      return result;
    });
  }

  insertPrompt({ id, displayName, sortOrder, content }: Prompt) {
    this.#db.prepare(`
      INSERT INTO context_items (id, kind, config_type, display_name, sort_order, content)
      VALUES (?, 'system-prompt', 'boolean', ?, ?, ?)
    `).run(id, displayName, sortOrder, content);
  }

  deletePrompt(id: string) {
    const statement = this.#db.prepare("DELETE FROM context_items WHERE id = ? AND kind = 'system-prompt' AND content IS NOT NULL");
    if (statement.run(id).changes !== 1) throw new Error("Cannot delete a system prompt that does not exist.");
  }

  update(items: readonly ContextCatalogItem[]): void {
    const statement = this.#db.prepare("UPDATE context_items SET display_name=?, sort_order=?, content=? WHERE id=? AND kind=?");
    writeTransaction(this.#db, () => {
      for (const item of items) {
        if (item.kind === "conversation-history") {
          this.#db.prepare("UPDATE context_history SET display_name=? WHERE id=1").run(item.displayName);
          continue;
        }
        const content = item.kind === "system-prompt" ? item.content : null;
        if (statement.run(item.displayName, item.sortOrder, content, item.id, item.kind).changes !== 1) {
          throw new Error("Cannot update a context catalog item that does not exist.");
        }
      }
    });
  }
}
