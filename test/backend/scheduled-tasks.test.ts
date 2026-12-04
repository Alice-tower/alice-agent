import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as yieldToProcess } from "node:timers/promises";
import { ApplicationError } from "../../src/api/application-error.ts";
import type { ScheduledTaskRun } from "../../src/api/scheduled-tasks.ts";
import { ScheduledTaskService, type ScheduledTaskChats } from "../../src/scheduled-tasks/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";

const epoch = Date.parse("2026-12-04T00:00:00.000Z");
const timezone = "Asia/Shanghai";
const llm = { kind: "llm", text: "汇总", target: { kind: "persistent-chat" } } as const;
const chats: ScheduledTaskChats = {
  hasConversation: () => false,
  createConversation: () => { assert.fail("unexpected chat creation"); },
  submit: () => { assert.fail("unexpected chat submission"); },
  findRequest: () => undefined,
  waitForUpdate: () => { assert.fail("unexpected chat wait"); },
};

test("startup logs each missed occurrence, and explicit retries append exactly one execution", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  const storage = openSqliteStorage(":memory:");
  const submitted: string[] = [];
  const service = new ScheduledTaskService({
    store: storage.scheduledTasks, now: () => now,
    chats: {
      ...chats,
      submit(scope, text, source) {
        submitted.push(source.runId);
        assert.equal(scope, "persistent-chat");
        assert.equal(text, "汇总");
        assert.ok(source.retryOfRunId);
        return { id: "21", status: "completed", createdAt: now, updatedAt: now, finishedAt: now };
      },
    },
  });
  t.after(async () => { await service.stop(); storage.close(); });
  const once = service.savePlan({ name: "一次", action: llm, schedule: { kind: "once", at: now + 45_000, timezone } });
  const cron = service.savePlan({ name: "重复", action: llm, schedule: { kind: "cron", expression: "* * * * *", timezone } });
  const paused = service.savePlan({ name: "暂停", action: llm, schedule: { kind: "cron", expression: "* * * * *", timezone } });
  service.setEnabled(paused.id, false);

  now += 150_000;
  service.start();
  t.mock.timers.tick(1);
  assert.deepEqual(submitted, []);
  const missed = service.runs({ page: 1 }).items;
  assert.deepEqual(missed.map(run => run.scheduledAt - epoch).sort((a, b) => a - b), [45_000, 60_000, 120_000]);
  assert.ok(missed.every(run => run.status === "skipped" && run.reason?.code === "missed-on-restart" && run.startedAt === null));
  assert.equal(storage.scheduledTasks.plan(once.id)?.status, "exhausted");
  assert.deepEqual(service.upcoming().plans.map(plan => [plan.id, plan.nextRunAt]), [[cron.id, epoch + 180_000]]);
  assert.equal(service.summary().hasUnreadFailures, true);

  const original = missed.find(run => run.planId === once.id)!;
  const requestId = randomUUID();
  const result = service.retry(original.id, requestId);
  assert.equal(result.status, "completed");
  assert.equal(result.chatRunId, "21");
  assert.equal(result.scheduledAt, original.scheduledAt);
  assert.equal(result.retryOfRunId, original.id);
  assert.deepEqual(service.retry(original.id, requestId), result);
  assert.deepEqual(submitted, [requestId]);
  assert.equal(service.run(original.id).status, "skipped");
  assert.equal(storage.scheduledTasks.plan(once.id)?.status, "exhausted");
  assert.equal(service.acknowledge([original.id]).hasUnreadFailures, true);
  assert.equal(service.runs({ page: 1, unreadOnly: true }).total, 2);
  assert.equal(service.acknowledge(missed.map(run => run.id)).hasUnreadFailures, false);
});

test("a busy conversation and a delayed online tick are terminal skips", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  const storage = openSqliteStorage(":memory:");
  let submissions = 0;
  const service = new ScheduledTaskService({
    store: storage.scheduledTasks, now: () => now,
    chats: {
      ...chats,
      submit() {
        submissions++;
        throw new ApplicationError(409, "conversation-busy", "会话仍在执行。");
      },
    },
  });
  t.after(async () => { await service.stop(); storage.close(); });
  service.savePlan({ name: "会话忙", action: llm, schedule: { kind: "once", at: now + 500, timezone } });
  service.savePlan({ name: "已错过", action: llm, schedule: { kind: "once", at: now + 1_000, timezone } });
  service.start();
  t.mock.timers.tick(1);
  now += 500;
  t.mock.timers.tick(500);
  await Promise.resolve();
  const busy = service.runs({ page: 1 }).items[0]!;
  assert.equal(busy.status, "skipped");
  assert.equal(busy.reason?.code, "conversation-busy");
  assert.equal(busy.startedAt, null);

  now += 5_000;
  t.mock.timers.tick(500);
  const delayed = service.runs({ page: 1 }).items[0]!;
  assert.equal(delayed.status, "skipped");
  assert.equal(delayed.reason?.code, "missed-deadline");
  assert.equal(submissions, 1);
  assert.equal(service.upcoming().plans.length, 0);
  assert.equal(service.acknowledge([busy.id]).hasUnreadFailures, true);
});

test("editing or pausing before the first scan preserves missed records with the old plan", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  const storage = openSqliteStorage(":memory:");
  const service = new ScheduledTaskService({ store: storage.scheduledTasks, chats, now: () => now });
  t.after(async () => { await service.stop(); storage.close(); });
  const cron = service.savePlan({ name: "原规则", action: llm, schedule: { kind: "cron", expression: "* * * * *", timezone } });
  now += 120_001;
  service.start();
  service.savePlan({ name: "新规则", action: llm, schedule: { kind: "cron", expression: "0 * * * *", timezone } }, cron.id);
  assert.equal(service.setEnabled(cron.id, false).status, "paused");
  const missed = service.runs({ page: 1 }).items;
  assert.equal(missed.length, 2);
  assert.ok(missed.every(run => run.planName === "原规则" && run.reason?.code === "missed-on-restart"));
});

test("a restart reconciles already accepted model work and terminally closes unstarted and unknown attempts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const storage = openSqliteStorage(":memory:");
  const planIds = [randomUUID(), randomUUID(), randomUUID()];
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const now = epoch + 30_000;
  const service = new ScheduledTaskService({
    store: storage.scheduledTasks, now: () => now,
    chats: {
      ...chats,
      findRequest: (scope, requestId) => scope === "persistent-chat" && requestId === ids[0]
        ? { id: "3", status: "completed", createdAt: epoch, updatedAt: epoch + 200, finishedAt: epoch + 200 } : undefined,
    },
  });
  t.after(async () => { await service.stop(); storage.close(); });
  for (const [index, id] of ids.entries()) {
    const planId = planIds[index]!;
    const action = index === 2 ? { kind: "script", path: "/no-operation" } as const : llm;
    const running = index === 2;
    storage.scheduledTasks.savePlan({
      id: planId, name: "计划", action, schedule: { kind: "once", at: epoch, timezone },
      status: "exhausted", nextRunAt: null, createdAt: epoch, updatedAt: epoch,
    });
    storage.scheduledTasks.addRun({
      id, planId, planName: "计划", action, scheduledAt: epoch, createdAt: epoch, startedAt: running ? epoch : null,
      status: running ? "running" : "pending", finishedAt: null, retryOfRunId: null, chatScope: index === 0 ? "persistent-chat" : null,
      chatRunId: null, scriptResult: null, reason: null, failureSeenAt: null,
    });
  }
  service.start();
  assert.deepEqual(ids.map(id => service.run(id).status), ["completed", "skipped", "interrupted"]);
  assert.equal(service.run(ids[0]!).chatRunId, "3");
  assert.equal(service.run(ids[0]!).finishedAt, epoch + 200);
});

test("script plans store bounded output and real failures; manual resend keeps the original script snapshot", {
  skip: process.platform === "win32" ? "Unix executable script fixture" : false, timeout: 10_000,
}, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp", "scheduled-scripts-"));
  const script = resolve(dir, "scheduled test.sh");
  const storage = openSqliteStorage(":memory:");
  const service = new ScheduledTaskService({ store: storage.scheduledTasks, chats, now: () => now });
  t.after(async () => { await service.stop(); storage.close(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(script, "#!/bin/sh\nhead -c 20000 /dev/zero | tr '\\000' x\nprintf 'failure' >&2\nexit 7\n", { mode: 0o700 });
  const plan = service.savePlan({ name: "脚本", action: { kind: "script", path: script }, schedule: { kind: "once", at: now + 500, timezone } });
  service.start();
  t.mock.timers.tick(1);
  now += 500;
  t.mock.timers.tick(500);
  async function finish(id: string): Promise<ScheduledTaskRun> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const run = service.run(id);
      if (run.finishedAt !== null) return run;
      await yieldToProcess();
    }
    assert.fail("script never finished");
  }
  const first = await finish(service.runs({ page: 1 }).items[0]!.id);
  assert.equal(first.status, "failed");
  assert.equal(first.reason?.code, "script-exit");
  assert.deepEqual(first.scriptResult, { exitCode: 7, stdout: "x".repeat(16 * 1024), stderr: "failure", truncated: true });
  service.savePlan({ schedule: plan.schedule, name: "改名", action: { kind: "script", path: resolve(dir, "not-used") } }, plan.id);
  await writeFile(script, "#!/bin/sh\nprintf 'recovered'\n", { mode: 0o700 });
  const retry = await finish(service.retry(first.id, randomUUID()).id);
  assert.equal(retry.status, "completed");
  assert.equal(retry.planName, "脚本");
  assert.equal(retry.scriptResult?.stdout, "recovered");
});
