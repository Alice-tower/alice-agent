import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ModelRequestDetailSchema, ModelRequestSummarySchema, type ModelRequestGroup } from "../api/contracts.ts";
import type { ModelRequestRecord } from "../run-execution/index.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

const retention = 200;
const summaryFields = `CAST(record.id AS TEXT) AS id, CAST(record.run_id AS TEXT) AS runId,
  record.turn, record.created_at AS createdAt, record.model`;
const listRowSchema = ModelRequestSummarySchema.extend({ inputPreview: SqliteTextSchema, inputCreatedAt: z.number() });
const detailRowSchema = ModelRequestSummarySchema.extend({ assemblyJson: z.string(), requestJson: z.string() });

export function createModelRequestTable(db: DatabaseSync): void {
  db.exec(`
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

export class SqliteModelRequests {
  readonly #db: DatabaseSync;
  readonly #scope: string;
  readonly #inputTable: "session_chat_events" | "persistent_chat_events";
  readonly #sessionFilter: string;

  constructor(db: DatabaseSync, sessionId?: string) {
    this.#db = db;
    this.#scope = sessionId ?? "persistent-chat";
    this.#inputTable = sessionId === undefined ? "persistent_chat_events" : "session_chat_events";
    this.#sessionFilter = sessionId === undefined ? "" : " AND input.session_id=record.scope";
  }

  save(runId: string, record: ModelRequestRecord): void {
    const { turn, createdAt, model, assembly, request } = record;
    const assemblyJson = JSON.stringify(assembly);
    const requestJson = JSON.stringify(request);
    writeTransaction(this.#db, () => {
      this.#db.prepare(`
        INSERT INTO model_request_records(scope, run_id, turn, created_at, model, assembly_json, request_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(this.#scope, Number(runId), turn, createdAt, model, assemblyJson, requestJson);
      this.#db.prepare(`
        DELETE FROM model_request_records WHERE id < (
          SELECT id FROM model_request_records ORDER BY id DESC LIMIT 1 OFFSET ?
        )
      `).run(retention - 1);
    });
  }

  list(): ModelRequestGroup[] {
    const rows = this.#db.prepare(`
      SELECT ${summaryFields}, input.created_at AS inputCreatedAt, substr(CAST(input.text AS BLOB), 1, 480) AS inputPreview
      FROM model_request_records AS record
      JOIN ${this.#inputTable} AS input ON input.id=record.run_id AND input.id=input.run_id${this.#sessionFilter}
      WHERE record.scope=? ORDER BY record.id DESC
    `).all(this.#scope);
    const groups = new Map<string, ModelRequestGroup>();
    for (const row of rows) {
      const { inputCreatedAt, inputPreview, ...summary } = listRowSchema.parse(row);
      const group = groups.get(summary.runId);
      if (group) group.requests.unshift(summary);
      else groups.set(summary.runId, {
        runId: summary.runId, inputCreatedAt, inputPreview: inputPreview.slice(0, 120).toWellFormed(), requests: [summary],
      });
    }
    return [...groups.values()];
  }

  detail(id: string) {
    const row = this.#db.prepare(`
      SELECT ${summaryFields}, record.assembly_json AS assemblyJson, record.request_json AS requestJson
      FROM model_request_records AS record WHERE record.scope=? AND record.id=?
    `).get(this.#scope, Number(id));
    if (!row) return undefined;
    const { assemblyJson, requestJson, ...summary } = detailRowSchema.parse(row);
    return ModelRequestDetailSchema.parse({ ...summary, assembly: JSON.parse(assemblyJson), request: JSON.parse(requestJson) });
  }
}
