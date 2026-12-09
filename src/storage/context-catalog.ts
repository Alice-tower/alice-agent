import type { DatabaseSync } from "node:sqlite";
import { ContextCatalogItemSchema } from "../api/contracts.ts";
import type { ContextCatalogItem, ContextCatalogStore } from "../context/index.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

const CatalogRowSchema = ContextCatalogItemSchema.pick({ id: true, kind: true, configType: true, displayName: true, sortOrder: true }).extend({
  displayName: SqliteTextSchema.pipe(ContextCatalogItemSchema.shape.displayName),
});

export class SqliteContextCatalogStore implements ContextCatalogStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  initialize(items: readonly ContextCatalogItem[]): ContextCatalogItem[] {
    const insert = this.#db.prepare(`
      INSERT INTO context_items (id, kind, config_type, display_name, sort_order) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET config_type = excluded.config_type
        WHERE context_items.kind = excluded.kind AND context_items.config_type != excluded.config_type
    `);
    return writeTransaction(this.#db, () => {
      for (const item of items) insert.run(item.id, item.kind, item.configType, item.displayName, item.sortOrder);
      return this.#db.prepare(`
        SELECT id, kind, config_type AS configType, CAST(display_name AS BLOB) AS displayName, sort_order AS sortOrder
        FROM context_items ORDER BY kind, sort_order, id
      `).all().map(row => CatalogRowSchema.parse(row));
    });
  }

  update(items: readonly Pick<ContextCatalogItem, "id" | "displayName" | "sortOrder">[]): void {
    const statement = this.#db.prepare("UPDATE context_items SET display_name=?, sort_order=? WHERE id=?");
    writeTransaction(this.#db, () => {
      for (const { id, displayName, sortOrder } of items) {
        if (statement.run(displayName, sortOrder, id).changes !== 1) throw new Error("Cannot update a context catalog item that does not exist.");
      }
    });
  }
}
