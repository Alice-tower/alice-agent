import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as yieldToProcess, setTimeout as delay } from "node:timers/promises";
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
  assert.equal(service.summary().chatRevision, 0);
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
  assert.equal(service.summary().chatRevision, 1);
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
  const planIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const now = epoch + 30_000;
  const service = new ScheduledTaskService({
    store: storage.scheduledTasks, now: () => now,
    chats: {
      ...chats,
      findRequest: (scope, requestId) => {
        if (scope !== "persistent-chat") return undefined;
        if (requestId === ids[0]) {
          return {
            id: "3", status: "completed", createdAt: epoch, updatedAt: epoch + 200, finishedAt: epoch + 200,
            scheduledTask: { planId: planIds[0]!, runId: ids[0]!, planName: "计划", scheduledAt: epoch, retryOfRunId: null },
          };
        }
        // A manual chat message that happens to share the same requestId must never be adopted.
        if (requestId === ids[3]) {
          return { id: "9", status: "completed", createdAt: epoch, updatedAt: epoch + 100, finishedAt: epoch + 100 };
        }
        return undefined;
      },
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
      status: running ? "running" : "pending", finishedAt: null, retryOfRunId: null,
      chatScope: index === 0 || index === 3 ? "persistent-chat" : null,
      chatRunId: null, scriptResult: null, reason: null, failureSeenAt: null,
    });
  }
  service.start();
  assert.deepEqual(ids.map(id => service.run(id).status), ["completed", "skipped", "interrupted", "skipped"]);
  assert.equal(service.run(ids[0]!).chatRunId, "3");
  assert.equal(service.run(ids[0]!).finishedAt, epoch + 200);
  assert.equal(service.run(ids[3]!).chatRunId, null);
  assert.equal(service.run(ids[3]!).reason?.code, "missed-on-restart");
});

test("stopping while a chat run is still active leaves it open for startup reconciliation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  const storage = openSqliteStorage(":memory:");
  const active = new Map<string, {
    id: string; status: "running" | "completed" | "cancelled"; createdAt: number; updatedAt: number; finishedAt?: number;
    error?: { code: string; message: string }; scheduledTask: {
      planId: string; runId: string; planName: string; scheduledAt: number; retryOfRunId: null;
    };
  }>();
  let nextChatId = 1;
  const liveChats: ScheduledTaskChats = {
    ...chats,
    submit(_scope, _text, source) {
      const chat = {
        id: String(nextChatId++), status: "running" as const, createdAt: now, updatedAt: now,
        scheduledTask: { ...source, retryOfRunId: null },
      };
      active.set(source.runId, chat);
      return { ...chat };
    },
    findRequest: (_scope, requestId) => {
      const chat = active.get(requestId);
      return chat && { ...chat };
    },
    waitForUpdate: (_scope, id, _after, signal) => new Promise(resolve => {
      const current = () => {
        const match = [...active.values()].find(item => item.id === id);
        assert.ok(match);
        return { ...match };
      };
      if (signal.aborted) { resolve(current()); return; }
      signal.addEventListener("abort", () => resolve(current()), { once: true });
    }),
  };
  const first = new ScheduledTaskService({ store: storage.scheduledTasks, chats: liveChats, now: () => now });
  let restarted: ScheduledTaskService | undefined;
  t.after(async () => { await Promise.all([first.stop(), restarted?.stop()]); storage.close(); });
  first.savePlan({ name: "压线完成", action: llm, schedule: { kind: "once", at: now + 500, timezone } });
  first.savePlan({ name: "主动取消", action: llm, schedule: { kind: "once", at: now + 500, timezone } });
  first.start();
  t.mock.timers.tick(1);
  now += 500;
  t.mock.timers.tick(500);
  await Promise.resolve();
  const runs = first.runs({ page: 1 }).items;
  assert.equal(runs.length, 2);
  assert.ok(runs.every(run => run.status === "running"));

  // Stopping the scheduler before the chat services finish settling must not lock the runs as interrupted.
  await first.stop();
  assert.ok(runs.every(run => storage.scheduledTasks.run(run.id)?.status === "running"));

  const completedRun = runs.find(run => run.planName === "压线完成")!;
  const cancelledRun = runs.find(run => run.planName === "主动取消")!;
  Object.assign(active.get(completedRun.id)!, { status: "completed", updatedAt: now + 10, finishedAt: now + 10 });
  Object.assign(active.get(cancelledRun.id)!, {
    status: "cancelled", updatedAt: now + 20, finishedAt: now + 20, error: { code: "cancelled", message: "任务已取消。" },
  });

  restarted = new ScheduledTaskService({ store: storage.scheduledTasks, chats: liveChats, now: () => now + 50 });
  restarted.start();
  assert.equal(restarted.run(completedRun.id).status, "completed");
  assert.equal(restarted.run(completedRun.id).finishedAt, now + 10);
  assert.equal(restarted.run(cancelledRun.id).status, "cancelled");
  assert.equal(restarted.run(cancelledRun.id).reason?.code, "cancelled");
  assert.equal(restarted.summary().hasUnreadFailures, false);
});

test("retry requestId colliding with a manual chat fails with request-conflict instead of adopting it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = epoch;
  const storage = openSqliteStorage(":memory:");
  const collidingId = randomUUID();
  const service = new ScheduledTaskService({
    store: storage.scheduledTasks, now: () => now,
    chats: {
      ...chats,
      submit() { throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。"); },
      findRequest: (scope, requestId) => scope === "persistent-chat" && requestId === collidingId
        ? { id: "42", status: "completed", createdAt: epoch, updatedAt: epoch + 10, finishedAt: epoch + 10 } : undefined,
    },
  });
  t.after(async () => { await service.stop(); storage.close(); });
  service.savePlan({ name: "早报", action: llm, schedule: { kind: "once", at: now + 500, timezone } });
  now += 5_000;
  service.start();
  t.mock.timers.tick(1);
  const missed = service.runs({ page: 1 }).items[0]!;
  const accepted = service.retry(missed.id, collidingId);
  await Promise.resolve();
  const retried = service.run(accepted.id);
  assert.equal(retried.status, "failed");
  assert.equal(retried.reason?.code, "request-conflict");
  assert.equal(retried.chatRunId, null);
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

test("stopping a scheduled script also terminates a child that closed its output pipes", {
  skip: process.platform === "win32" ? "POSIX process group fixture" : false, timeout: 10_000,
}, async t => {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp/scheduled-script-stop-"));
  const script = resolve(dir, "scheduled.sh");
  const ready = resolve(dir, "ready");
  const finished = resolve(dir, "finished");
  const storage = openSqliteStorage(":memory:");
  let now = epoch;
  const service = new ScheduledTaskService({ store: storage.scheduledTasks, chats, now: () => now });
  t.after(async () => { await service.stop(); storage.close(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(script, "#!/bin/sh\n(\n  trap '' TERM\n  touch ready\n  sleep 2\n  touch finished\n) </dev/null >/dev/null 2>&1 &\nwait\n", { mode: 0o700 });
  service.savePlan({ name: "带子进程的脚本", action: { kind: "script", path: script },
    schedule: { kind: "once", at: now + 500, timezone } });
  service.start();
  now += 500;
  const deadline = Date.now() + 3_000;
  while (!existsSync(ready) && Date.now() < deadline) await delay(10);
  assert.ok(existsSync(ready));
  const readyAt = Date.now();

  await service.stop();
  assert.equal(service.runs({ page: 1 }).items[0]?.status, "interrupted");
  await delay(Math.max(0, readyAt + 2_200 - Date.now()));
  assert.equal(existsSync(finished), false);
});
