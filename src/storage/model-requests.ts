import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ModelRequestDetailSchema, ModelRequestSummarySchema, RunIdSchema, RunUsageSchema, TokenCountsSchema } from "../api/contracts.ts";
import type { ModelRequestGroup, RunUsage, TokenCounts } from "../api/contracts.ts";
import type { FinishModelRequest, ModelRequestRecord } from "../run-execution/index.ts";
import { inputPreview } from "./chat-input.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

const retention = 200;
const tokenColumns: Record<keyof TokenCounts, string> = {
  inputTokens: "input_tokens", outputTokens: "output_tokens", totalTokens: "total_tokens",
  cachedInputTokens: "cached_input_tokens", reasoningTokens: "reasoning_tokens",
};
const tokenKeys = TokenCountsSchema.keyof().options;
const tokenFields = tokenKeys.map(key => {
  const column = `record.${tokenColumns[key]}`;
  return `CASE WHEN ${column} <= ${Number.MAX_SAFE_INTEGER} THEN ${column} END AS ${key}`;
}).join(", ");
const summaryFields = `CAST(record.id AS TEXT) AS id, CAST(record.run_id AS TEXT) AS runId,
  record.turn, record.created_at AS createdAt, record.model, record.status, record.finished_at AS finishedAt,
  ${tokenFields}`;
const usageFields = tokenKeys.map(key => {
  const column = tokenColumns[key];
  // Even safe individual counts can overflow node:sqlite's integer reader when added.
  // TOTAL avoids integer overflow. Keep only exact, reported sums of nonnegative counts.
  return `CASE WHEN COUNT(${column}) > 0 AND TOTAL(${column}) <= ${Number.MAX_SAFE_INTEGER}
    THEN TOTAL(${column}) END AS ${key}, COUNT(${column}) AS ${key}Reports`;
}).join(", ");
const usageRowSchema = z.object({ runId: RunIdSchema, ...RunUsageSchema.omit({ partial: true }).shape });
const listRowSchema = ModelRequestSummarySchema.extend({ inputPreview: SqliteTextSchema, inputCreatedAt: z.number() });
const detailRowSchema = ModelRequestSummarySchema.extend({ assemblyJson: z.string(), requestJson: z.string() });

export function createModelRequestTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE model_request_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      run_id INTEGER NOT NULL CHECK (run_id > 0),
      turn INTEGER NOT NULL CHECK (turn > 0),
      created_at INTEGER NOT NULL,
      model TEXT NOT NULL,
      provider_id TEXT,
      policy_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'limited', 'failed', 'cancelled', 'interrupted', 'unknown')),
      finished_at INTEGER,
      input_tokens INTEGER CHECK (input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens >= 0),
      cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
      reasoning_tokens INTEGER CHECK (reasoning_tokens >= 0)
    ) STRICT;
    CREATE INDEX model_request_records_run ON model_request_records(scope, run_id, turn);
    CREATE INDEX model_request_records_running ON model_request_records(id) WHERE status='running';
    CREATE TABLE model_request_details (
      request_id INTEGER PRIMARY KEY REFERENCES model_request_records(id),
      assembly_json TEXT NOT NULL CHECK (json_type(assembly_json) = 'object'),
      request_json TEXT NOT NULL CHECK (json_type(request_json) = 'object')
    ) STRICT;
  `);
}

export function migrateModelRequests(db: DatabaseSync): void {
  db.exec("ALTER TABLE model_request_records RENAME TO legacy_model_requests");
  createModelRequestTables(db);
  db.exec(`
    INSERT INTO model_request_records(id, scope, run_id, turn, created_at, model, provider_id, policy_id, status)
    SELECT id, scope, run_id, turn, created_at, model,
      json_extract(assembly_json, '$.policy.providerId'), json_extract(assembly_json, '$.policy.id'), 'unknown'
    FROM legacy_model_requests;
    INSERT INTO model_request_details(request_id, assembly_json, request_json)
    SELECT id, assembly_json, request_json FROM legacy_model_requests ORDER BY id DESC LIMIT ${retention};
    DROP TABLE legacy_model_requests;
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

  save(runId: string, record: ModelRequestRecord): FinishModelRequest {
    const { turn, createdAt, model, assembly, request } = record;
    const assemblyJson = JSON.stringify(assembly);
    const requestJson = JSON.stringify(request);
    const id = writeTransaction(this.#db, () => {
      const { lastInsertRowid } = this.#db.prepare(`
        INSERT INTO model_request_records(scope, run_id, turn, created_at, model, provider_id, policy_id, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running')
      `).run(this.#scope, Number(runId), turn, createdAt, model, assembly.policy.providerId, assembly.policy.id);
      this.#db.prepare(`
        INSERT INTO model_request_details(request_id, assembly_json, request_json) VALUES (?, ?, ?)
      `).run(lastInsertRowid, assemblyJson, requestJson);
      this.#db.prepare(`
        DELETE FROM model_request_details WHERE request_id < (
          SELECT request_id FROM model_request_details ORDER BY request_id DESC LIMIT 1 OFFSET ?
        )
      `).run(retention - 1);
      return lastInsertRowid;
    });
    return ({ status, finishedAt, usage }) => {
      this.#db.prepare(`
        UPDATE model_request_records SET status=?, finished_at=?, input_tokens=?, output_tokens=?,
          total_tokens=?, cached_input_tokens=?, reasoning_tokens=?
        WHERE id=? AND status='running'
      `).run(status, finishedAt, usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.totalTokens ?? null,
        usage?.cachedInputTokens ?? null, usage?.reasoningTokens ?? null, id);
    };
  }

  // History loads all totals for a scope in one query. Live completion reads only its own run.
  usageByRun(runId?: string): Map<string, RunUsage> {
    const rows = this.#db.prepare(`
      SELECT CAST(run_id AS TEXT) AS runId, COUNT(*) AS requestCount, ${usageFields}
      FROM model_request_records WHERE scope=?${runId === undefined ? "" : " AND run_id=?"}
      GROUP BY run_id
    `).all(this.#scope, ...(runId === undefined ? [] : [Number(runId)]));
    const usages = new Map<string, RunUsage>();
    for (const row of rows) {
      const { runId: id, ...usage } = usageRowSchema.parse(row);
      const partial = tokenKeys.filter(key => usage[key] !== null && row[`${key}Reports`] !== usage.requestCount);
      usages.set(id, { ...usage, partial });
    }
    return usages;
  }

  latestUsage(): TokenCounts | null {
    // A scope runs serially. Use the (scope, run_id, turn) index, breaking retry ties by send ID.
    const row = this.#db.prepare(`
      SELECT ${tokenFields} FROM model_request_records AS record
      WHERE scope=? AND status IN ('completed', 'limited', 'unknown')
      ORDER BY run_id DESC, turn DESC, id DESC LIMIT 1
    `).get(this.#scope);
    return row ? TokenCountsSchema.parse(row) : null;
  }

  list(): ModelRequestGroup[] {
    // Start with the bounded detail table, even when a scope has years of requests.
    const rows = this.#db.prepare(`
      SELECT ${summaryFields}, input.created_at AS inputCreatedAt, coalesce(substr(CAST(input.text AS BLOB), 1, 480), x'') AS inputPreview
      FROM model_request_details AS detail
      CROSS JOIN model_request_records AS record ON record.id=detail.request_id
      JOIN ${this.#inputTable} AS input ON input.id=record.run_id AND input.id=input.run_id${this.#sessionFilter}
      WHERE record.scope=? ORDER BY detail.request_id DESC
    `).all(this.#scope);
    const groups = new Map<string, ModelRequestGroup>();
    for (const row of rows) {
      const { inputCreatedAt, inputPreview: text, ...summary } = listRowSchema.parse(row);
      const group = groups.get(summary.runId);
      if (group) group.requests.unshift(summary);
      else groups.set(summary.runId, {
        runId: summary.runId, inputCreatedAt, inputPreview: inputPreview(text, 120), requests: [summary],
      });
    }
    return [...groups.values()];
  }

  detail(id: string) {
    const row = this.#db.prepare(`
      SELECT ${summaryFields}, detail.assembly_json AS assemblyJson, detail.request_json AS requestJson
      FROM model_request_records AS record JOIN model_request_details AS detail ON detail.request_id=record.id
      WHERE record.scope=? AND record.id=?
    `).get(this.#scope, Number(id));
    if (!row) return undefined;
    const { assemblyJson, requestJson, ...summary } = detailRowSchema.parse(row);
    return ModelRequestDetailSchema.parse({ ...summary, assembly: JSON.parse(assemblyJson), request: JSON.parse(requestJson) });
  }
}
