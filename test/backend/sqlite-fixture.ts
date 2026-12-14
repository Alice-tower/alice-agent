import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

export async function databasePath(t: TestContext) {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/sqlite-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return resolve(directory, "chat.sqlite");
}

/** Restore the unsplit request table used in database versions 9 through 12. */
export function restoreLegacyModelRequests(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE model_request_details;
    DROP TABLE model_request_records;
    CREATE TABLE model_request_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      run_id INTEGER NOT NULL CHECK (run_id > 0),
      turn INTEGER NOT NULL CHECK (turn > 0),
      created_at INTEGER NOT NULL,
      model TEXT NOT NULL,
      assembly_json TEXT NOT NULL CHECK (json_type(assembly_json) = 'object'),
      request_json TEXT NOT NULL CHECK (json_type(request_json) = 'object')
    ) STRICT;
    CREATE INDEX model_request_records_scope ON model_request_records(scope, id);
  `);
}
