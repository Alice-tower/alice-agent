import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ScheduledTaskPlan, ScheduledTaskRun } from "../../src/api/scheduled-tasks.ts";
import { initialSystemPrompt } from "../../src/context/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";
import { restoreLegacyModelRequests } from "./sqlite-fixture.ts";

function once(): ScheduledTaskPlan {
  return {
    id: randomUUID(), name: "日报", status: "enabled", schedule: { kind: "once", at: 1000, timezone: "Asia/Shanghai" },
    action: { kind: "script", path: "/tmp/test-script" }, nextRunAt: 1000, createdAt: 10, updatedAt: 10,
  };
}

function runFor(plan: ScheduledTaskPlan, scheduledAt: number): ScheduledTaskRun {
  return {
    id: randomUUID(), planId: plan.id, planName: plan.name, action: plan.action, scheduledAt, createdAt: scheduledAt,
    startedAt: null, finishedAt: null, retryOfRunId: null, status: "pending", chatScope: null, chatRunId: null,
    scriptResult: null, reason: null, failureSeenAt: null,
  };
}

test("v9 databases gain schedules without changing existing conversations and context catalog", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/scheduled-task-storage-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const path = resolve(directory, "alice.sqlite");
  const initial = openSqliteStorage(path);
  const plan = once();
  const catalog = { id: "rule.history", kind: "conversation-history", configType: "boolean", displayName: "旧历史", sortOrder: 0 } as const;
  const { id: sessionId } = initial.chat.createConversation();
  initial.contextCatalog.initialize([catalog]);
  initial.close();
  const legacy = new DatabaseSync(path);
  try {
    restoreLegacyModelRequests(legacy);
    legacy.exec("DROP TABLE scheduled_task_runs; DROP TABLE scheduled_task_plans; ALTER TABLE context_items DROP COLUMN content; PRAGMA user_version=9;");
  } finally { legacy.close(); }

  const upgraded = openSqliteStorage(path);
  try {
    assert.equal(upgraded.chat.listConversations()[0]?.id, sessionId);
    assert.deepEqual(upgraded.contextCatalog.initialize([]), [catalog, initialSystemPrompt]);
    assert.deepEqual(upgraded.scheduledTasks.upcoming(), []);
    upgraded.scheduledTasks.savePlan(plan);
  } finally { upgraded.close(); }
  const reopened = openSqliteStorage(path);
  try { assert.deepEqual(reopened.scheduledTasks.plan(plan.id), plan); }
  finally { reopened.close(); }
});

test("SQLite advances the plan with each occurrence and retains separate attempts and unread failures", () => {
  const storage = openSqliteStorage(":memory:");
  try {
    const store = storage.scheduledTasks;
    const plan = once();
    const occurrence = {
      ...runFor(plan, 1000), status: "skipped" as const, finishedAt: 1000,
      reason: { code: "missed", message: "错过原定时间" },
    };
    store.savePlan(plan);
    assert.deepEqual(store.due(999, 10), []);
    assert.deepEqual(store.due(1000, 10), [plan]);
    assert.equal(store.claim(plan, null, occurrence), true);
    assert.equal(store.claim(plan, null, { ...occurrence, id: randomUUID() }), false);
    assert.deepEqual(store.plan(plan.id), { ...plan, status: "exhausted", nextRunAt: null, updatedAt: 1000 });

    store.savePlan(plan);
    assert.equal(store.claim(plan, null, { ...occurrence, id: randomUUID() }), false);
    assert.deepEqual(store.upcoming(), []);
    assert.deepEqual(store.runs({ page: 1 }).items, [occurrence]);

    const retry = { ...runFor(plan, 1000), createdAt: 1200, retryOfRunId: occurrence.id };
    const anotherRetry = { ...retry, id: randomUUID(), createdAt: 1250 };
    store.addRun(retry);
    store.addRun(anotherRetry);
    assert.deepEqual(store.runs({ page: 1 }).items, [anotherRetry, retry, occurrence]);
    assert.equal(store.hasActiveRun(plan.id, retry.id), true);
    assert.equal(store.hasUnreadFailures(), true);
    store.acknowledge([occurrence.id, retry.id], 1300);
    assert.equal(store.hasUnreadFailures(), false);

    const updated = {
      ...retry, status: "failed" as const, startedAt: 1300, finishedAt: 1400,
      scriptResult: { exitCode: 1, stdout: "out\0put", stderr: "failure", truncated: false },
    };
    store.updateRun(updated);
    assert.deepEqual(store.run(retry.id), updated);
    assert.deepEqual(store.runs({ page: 1, unreadOnly: true }).items, [updated]);
    assert.equal(store.run(occurrence.id)?.failureSeenAt, 1300);
    assert.deepEqual(store.activeRuns(), [anotherRetry]);
    assert.deepEqual(store.plans({ page: 1, status: "exhausted", scheduleKind: "once", executorKind: "script" }).total, 1);
    assert.deepEqual(store.plans({ page: 1, status: "exhausted", executorKind: "llm" }).total, 0);
  } finally { storage.close(); }
});

test("SQLite rolls back a failed execution insert and binds newly created chat scopes atomically", () => {
  const storage = openSqliteStorage(":memory:");
  try {
    const store = storage.scheduledTasks;
    const plan: ScheduledTaskPlan = {
      ...once(), schedule: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
      action: { kind: "llm", text: "日\0报", target: { kind: "new-session" } },
    };
    store.savePlan(plan);
    assert.deepEqual(store.plan(plan.id), plan);
    const occurrence = runFor(plan, 1000);
    assert.equal(store.claim(plan, 2000, occurrence), true);
    const advanced = store.plan(plan.id);
    assert.ok(advanced);
    assert.throws(() => store.claim(advanced, 3000, { ...occurrence, scheduledAt: 2000 }), /UNIQUE constraint failed/);
    assert.deepEqual(store.plan(plan.id), advanced);

    assert.throws(() => store.assignChatScope(occurrence.id, () => {
      storage.chat.createConversation();
      throw new Error("binding failed");
    }), /binding failed/);
    assert.deepEqual(storage.chat.listConversations(), []);
    assert.equal(store.run(occurrence.id)?.chatScope, null);
    const scope = store.assignChatScope(occurrence.id, () => storage.chat.createConversation().id);
    assert.equal(store.assignChatScope(occurrence.id, () => assert.fail("Already bound")), scope);
    assert.equal(store.run(occurrence.id)?.chatScope, scope);
    assert.equal(storage.chat.listConversations()[0]?.id, scope);
  } finally { storage.close(); }
});
