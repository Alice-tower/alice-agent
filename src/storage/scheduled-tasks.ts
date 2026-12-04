import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import {
  SCHEDULED_TASK_PAGE_SIZE, ScheduledTaskPlanSchema, ScheduledTaskRunSchema,
  type ScheduledTaskPlan, type ScheduledTaskPlanPage, type ScheduledTaskPlanQuery,
  type ScheduledTaskRun, type ScheduledTaskRunPage, type ScheduledTaskRunQuery,
} from "../api/scheduled-tasks.ts";
import type { ScheduledTaskStore } from "../scheduled-tasks/index.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

const activeRun = "status IN ('pending', 'running')";
const failure = "status IN ('failed', 'skipped', 'interrupted')";
const unreadFailure = `failure_seen_at IS NULL AND ${failure}`;

export function createScheduledTaskTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE scheduled_task_plans (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('enabled', 'paused', 'exhausted')),
      schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('once', 'cron')),
      once_at INTEGER,
      cron_expr TEXT,
      timezone TEXT NOT NULL,
      next_run_at INTEGER,
      executor_kind TEXT NOT NULL CHECK (executor_kind IN ('script', 'llm')),
      script_path TEXT,
      input_text TEXT,
      target_kind TEXT CHECK (target_kind IN ('persistent-chat', 'existing-session', 'new-session')),
      target_session_id TEXT REFERENCES session_chat_state(session_id),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK ((status = 'enabled') = (next_run_at IS NOT NULL)),
      CHECK (
        (schedule_kind = 'once' AND once_at IS NOT NULL AND cron_expr IS NULL) OR
        (schedule_kind = 'cron' AND once_at IS NULL AND cron_expr IS NOT NULL)
      ),
      CHECK (
        (executor_kind = 'script' AND script_path IS NOT NULL AND input_text IS NULL
          AND target_kind IS NULL AND target_session_id IS NULL) OR
        (executor_kind = 'llm' AND script_path IS NULL AND input_text IS NOT NULL
          AND target_kind IS NOT NULL AND ((target_kind = 'existing-session') = (target_session_id IS NOT NULL)))
      )
    ) STRICT;
    CREATE INDEX scheduled_task_plans_due ON scheduled_task_plans(next_run_at, id) WHERE status = 'enabled';
    CREATE INDEX scheduled_task_plans_order ON scheduled_task_plans(created_at DESC, id DESC);

    CREATE TABLE scheduled_task_runs (
      id TEXT PRIMARY KEY NOT NULL,
      plan_id TEXT NOT NULL REFERENCES scheduled_task_plans(id) ON DELETE RESTRICT,
      plan_name TEXT NOT NULL,
      action_snapshot_json TEXT NOT NULL CHECK (json_type(action_snapshot_json) = 'object'),
      scheduled_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      retry_of_run_id TEXT REFERENCES scheduled_task_runs(id),
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped', 'interrupted', 'cancelled')),
      chat_scope TEXT,
      chat_run_id INTEGER CHECK (chat_run_id > 0),
      exit_code INTEGER,
      stdout TEXT,
      stderr TEXT,
      output_truncated INTEGER CHECK (output_truncated IN (0, 1)),
      reason_code TEXT,
      reason_message TEXT,
      failure_seen_at INTEGER,
      CHECK (retry_of_run_id != id),
      CHECK ((${activeRun}) = (finished_at IS NULL)),
      CHECK (status != 'running' OR started_at IS NOT NULL),
      CHECK (chat_run_id IS NULL OR chat_scope IS NOT NULL),
      CHECK (chat_scope IS NULL OR json_extract(action_snapshot_json, '$.kind') IS 'llm'),
      CHECK (
        (stdout IS NULL AND stderr IS NULL AND exit_code IS NULL AND output_truncated IS NULL) OR
        (stdout IS NOT NULL AND stderr IS NOT NULL AND output_truncated IS NOT NULL
          AND json_extract(action_snapshot_json, '$.kind') IS 'script')
      ),
      CHECK ((reason_code IS NULL) = (reason_message IS NULL)),
      CHECK (failure_seen_at IS NULL OR ${failure})
    ) STRICT;
    CREATE UNIQUE INDEX scheduled_task_runs_scheduled_slot
      ON scheduled_task_runs(plan_id, scheduled_at) WHERE retry_of_run_id IS NULL;
    CREATE INDEX scheduled_task_runs_order ON scheduled_task_runs(created_at DESC, id DESC);
    CREATE INDEX scheduled_task_runs_active ON scheduled_task_runs(plan_id) WHERE ${activeRun};
    CREATE INDEX scheduled_task_runs_unread ON scheduled_task_runs(created_at DESC, id DESC) WHERE ${unreadFailure};
  `);
}

const planFields = `id, CAST(name AS BLOB) AS name, status, schedule_kind AS scheduleKind,
  once_at AS onceAt, cron_expr AS cronExpr, timezone, next_run_at AS nextRunAt, executor_kind AS executorKind,
  script_path AS scriptPath, CAST(input_text AS BLOB) AS inputText, target_kind AS targetKind, target_session_id AS targetSessionId,
  created_at AS createdAt, updated_at AS updatedAt`;
const runFields = `id, plan_id AS planId, CAST(plan_name AS BLOB) AS planName, action_snapshot_json AS actionJson,
  scheduled_at AS scheduledAt, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
  retry_of_run_id AS retryOfRunId, status, chat_scope AS chatScope, CAST(chat_run_id AS TEXT) AS chatRunId,
  exit_code AS exitCode, CAST(stdout AS BLOB) AS stdout, CAST(stderr AS BLOB) AS stderr, output_truncated AS outputTruncated,
  reason_code AS reasonCode, CAST(reason_message AS BLOB) AS reasonMessage, failure_seen_at AS failureSeenAt`;

function readPlan(row: Record<string, SQLOutputValue>): ScheduledTaskPlan {
  const { name, scheduleKind, onceAt, cronExpr, timezone, executorKind, scriptPath, inputText, targetKind, targetSessionId, ...plan } = row;
  return ScheduledTaskPlanSchema.parse({
    ...plan,
    name: SqliteTextSchema.parse(name),
    schedule: scheduleKind === "once" ? { kind: scheduleKind, at: onceAt, timezone } : { kind: scheduleKind, expression: cronExpr, timezone },
    action: executorKind === "script"
      ? { kind: executorKind, path: scriptPath }
      : { kind: executorKind, text: SqliteTextSchema.parse(inputText),
        target: targetKind === "existing-session" ? { kind: targetKind, sessionId: targetSessionId } : { kind: targetKind } },
  });
}

function readRun(row: Record<string, SQLOutputValue>): ScheduledTaskRun {
  const { planName, actionJson, exitCode, stdout, stderr, outputTruncated, reasonCode, reasonMessage, ...run } = row;
  return ScheduledTaskRunSchema.parse({
    ...run,
    planName: SqliteTextSchema.parse(planName),
    action: JSON.parse(z.string().parse(actionJson)),
    scriptResult: stdout === null ? null : {
      exitCode, stdout: SqliteTextSchema.parse(stdout), stderr: SqliteTextSchema.parse(stderr), truncated: outputTruncated === 1,
    },
    reason: reasonCode === null ? null : { code: reasonCode, message: SqliteTextSchema.parse(reasonMessage) },
  });
}

function runState(run: ScheduledTaskRun) {
  return [
    run.status, run.startedAt, run.finishedAt, run.chatScope, run.chatRunId === null ? null : Number(run.chatRunId),
    run.scriptResult?.exitCode ?? null, run.scriptResult?.stdout ?? null, run.scriptResult?.stderr ?? null,
    run.scriptResult === null ? null : Number(run.scriptResult.truncated), run.reason?.code ?? null, run.reason?.message ?? null,
  ] as const;
}

export class SqliteScheduledTaskStore implements ScheduledTaskStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  plan(id: string): ScheduledTaskPlan | undefined {
    const row = this.#db.prepare(`SELECT ${planFields} FROM scheduled_task_plans WHERE id=?`).get(id);
    return row && readPlan(row);
  }

  savePlan(plan: ScheduledTaskPlan): void {
    const { action, schedule } = plan;
    this.#db.prepare(`
      INSERT INTO scheduled_task_plans(
        id, name, status, schedule_kind, once_at, cron_expr, timezone, next_run_at,
        executor_kind, script_path, input_text, target_kind, target_session_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, status=excluded.status, schedule_kind=excluded.schedule_kind,
        once_at=excluded.once_at, cron_expr=excluded.cron_expr, timezone=excluded.timezone, next_run_at=excluded.next_run_at,
        executor_kind=excluded.executor_kind, script_path=excluded.script_path, input_text=excluded.input_text,
        target_kind=excluded.target_kind, target_session_id=excluded.target_session_id, updated_at=excluded.updated_at
    `).run(
      plan.id, plan.name, plan.status, schedule.kind, schedule.kind === "once" ? schedule.at : null,
      schedule.kind === "cron" ? schedule.expression : null, schedule.timezone, plan.nextRunAt,
      action.kind, action.kind === "script" ? action.path : null, action.kind === "llm" ? action.text : null,
      action.kind === "llm" ? action.target.kind : null,
      action.kind === "llm" && action.target.kind === "existing-session" ? action.target.sessionId : null,
      plan.createdAt, plan.updatedAt,
    );
  }

  plans({ page, status, executorKind, scheduleKind }: ScheduledTaskPlanQuery): ScheduledTaskPlanPage {
    const conditions: string[] = [];
    const values: string[] = [];
    if (status !== undefined) { conditions.push("status=?"); values.push(status); }
    if (executorKind !== undefined) { conditions.push("executor_kind=?"); values.push(executorKind); }
    if (scheduleKind !== undefined) { conditions.push("schedule_kind=?"); values.push(scheduleKind); }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const pageSize = SCHEDULED_TASK_PAGE_SIZE;
    const rows = this.#db.prepare(`
      SELECT ${planFields} FROM scheduled_task_plans ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(...values, pageSize, (page - 1) * pageSize);
    const total = z.int().parse(this.#db.prepare(`SELECT count(*) AS total FROM scheduled_task_plans ${where}`).get(...values)?.total);
    return { items: rows.map(readPlan), page, pageSize, total };
  }

  upcoming(): ScheduledTaskPlan[] {
    return this.#db.prepare(`
      SELECT ${planFields} FROM scheduled_task_plans WHERE status='enabled' ORDER BY next_run_at, id
    `).all().map(readPlan);
  }

  due(cutoff: number, limit: number): ScheduledTaskPlan[] {
    return this.#db.prepare(`
      SELECT ${planFields} FROM scheduled_task_plans WHERE status='enabled' AND next_run_at<=? ORDER BY next_run_at, id LIMIT ?
    `).all(cutoff, limit).map(readPlan);
  }

  claim(plan: ScheduledTaskPlan, nextRunAt: number | null, run: ScheduledTaskRun): boolean {
    if (run.planId !== plan.id || run.scheduledAt !== plan.nextRunAt || run.retryOfRunId !== null) {
      throw new Error("Scheduled task claim does not match the plan's next occurrence.");
    }
    return writeTransaction(this.#db, () => {
      const advanced = this.#db.prepare(`
        UPDATE scheduled_task_plans SET status=?, next_run_at=?, updated_at=?
        WHERE id=? AND status='enabled' AND next_run_at=?
      `).run(nextRunAt === null ? "exhausted" : "enabled", nextRunAt, run.createdAt, plan.id, plan.nextRunAt);
      return advanced.changes > 0 && this.#insertRun(run, true);
    });
  }

  run(id: string): ScheduledTaskRun | undefined {
    const row = this.#db.prepare(`SELECT ${runFields} FROM scheduled_task_runs WHERE id=?`).get(id);
    return row && readRun(row);
  }

  runs({ page, unreadOnly }: ScheduledTaskRunQuery): ScheduledTaskRunPage {
    const where = unreadOnly ? `WHERE ${unreadFailure}` : "";
    const pageSize = SCHEDULED_TASK_PAGE_SIZE;
    const rows = this.#db.prepare(`
      SELECT ${runFields} FROM scheduled_task_runs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(pageSize, (page - 1) * pageSize);
    const total = z.int().parse(this.#db.prepare(`SELECT count(*) AS total FROM scheduled_task_runs ${where}`).get()?.total);
    return { items: rows.map(readRun), page, pageSize, total };
  }

  #insertRun(run: ScheduledTaskRun, deduplicateOccurrence: boolean): boolean {
    const onConflict = deduplicateOccurrence
      ? "ON CONFLICT(plan_id, scheduled_at) WHERE retry_of_run_id IS NULL DO NOTHING" : "";
    return this.#db.prepare(`
      INSERT INTO scheduled_task_runs(
        id, plan_id, plan_name, action_snapshot_json, scheduled_at, created_at, retry_of_run_id, failure_seen_at,
        status, started_at, finished_at, chat_scope, chat_run_id, exit_code, stdout, stderr, output_truncated, reason_code, reason_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ${onConflict}
    `).run(
      run.id, run.planId, run.planName, JSON.stringify(run.action), run.scheduledAt, run.createdAt, run.retryOfRunId, run.failureSeenAt,
      ...runState(run),
    ).changes > 0;
  }

  addRun(run: ScheduledTaskRun): void {
    this.#insertRun(run, false);
  }

  updateRun(run: ScheduledTaskRun): void {
    const update = this.#db.prepare(`
      UPDATE scheduled_task_runs SET status=?, started_at=?, finished_at=?, chat_scope=?, chat_run_id=?,
        exit_code=?, stdout=?, stderr=?, output_truncated=?, reason_code=?, reason_message=?
      WHERE id=?
    `).run(...runState(run), run.id);
    if (!update.changes) throw new Error("Scheduled task execution does not exist.");
  }

  activeRuns(): ScheduledTaskRun[] {
    return this.#db.prepare(`SELECT ${runFields} FROM scheduled_task_runs WHERE ${activeRun} ORDER BY created_at, id`)
      .all().map(readRun);
  }

  hasActiveRun(planId: string, exceptId: string): boolean {
    return this.#db.prepare(`SELECT 1 FROM scheduled_task_runs WHERE plan_id=? AND id!=? AND ${activeRun} LIMIT 1`)
      .get(planId, exceptId) !== undefined;
  }

  assignChatScope(id: string, resolveScope: () => string): string {
    return writeTransaction(this.#db, () => {
      const run = this.run(id);
      if (!run || run.action.kind !== "llm" || run.finishedAt !== null) {
        throw new Error("Cannot assign a chat scope to this scheduled task execution.");
      }
      if (run.chatScope !== null) return run.chatScope;
      const scope = ScheduledTaskRunSchema.shape.chatScope.unwrap().parse(resolveScope());
      this.#db.prepare("UPDATE scheduled_task_runs SET chat_scope=? WHERE id=?").run(scope, id);
      return scope;
    });
  }

  acknowledge(ids: readonly string[], at: number): void {
    if (!ids.length) return;
    this.#db.prepare(`UPDATE scheduled_task_runs SET failure_seen_at=? WHERE ${unreadFailure}
      AND id IN (SELECT value FROM json_each(?))`).run(at, JSON.stringify(ids));
  }

  hasUnreadFailures(): boolean {
    return this.#db.prepare(`SELECT 1 FROM scheduled_task_runs WHERE ${unreadFailure} LIMIT 1`).get() !== undefined;
  }
}
