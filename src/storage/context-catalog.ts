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
      for (const item of items) insert.run(item.id, item.kind, item.configType, item.displayName, item.sortOrder);
      return this.#db.prepare(`
        SELECT id, kind, config_type AS configType, CAST(display_name AS BLOB) AS displayName, sort_order AS sortOrder,
          CAST(content AS BLOB) AS content
        FROM context_items WHERE kind != 'system-prompt' OR content IS NOT NULL ORDER BY kind, sort_order, id
      `).all().map(({ displayName, content, ...row }) => ContextCatalogItemSchema.parse({
        ...row, displayName: SqliteTextSchema.parse(displayName),
        ...(content !== null && { content: SqliteTextSchema.parse(content) }),
      }));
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
        const content = item.kind === "system-prompt" ? item.content : null;
        if (statement.run(item.displayName, item.sortOrder, content, item.id, item.kind).changes !== 1) {
          throw new Error("Cannot update a context catalog item that does not exist.");
        }
      }
    });
  }
}
