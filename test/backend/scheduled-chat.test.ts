import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { isRunActive, type ExecutionSnapshot } from "../../src/api/contracts.ts";
import type { ScheduledTaskSource } from "../../src/api/scheduled-tasks.ts";
import { scheduledChatAdapter } from "../../src/backend/scheduled-chat.ts";
import { ContextService } from "../../src/context/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { ProviderRegistry, type CompletionRequest } from "../../src/provider/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { ScheduledTaskService } from "../../src/scheduled-tasks/index.ts";
import { FileContextProfileStore, openSqliteStorage } from "../../src/storage/index.ts";
import { registerBackendTimeTool, textToolResult } from "../../src/tools/index.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

const basePrompt = "你是用户的私人助理。请用中文简洁回答。";

async function complete(submitted: Pick<ExecutionSnapshot, "id">, runner: RunService | PersistentChatService) {
  let run = runner.run(submitted.id);
  const signal = AbortSignal.timeout(3000);
  while (isRunActive(run.status) && !signal.aborted) run = await runner.waitForUpdate(run.id, run.updatedAt, signal);
  assert.equal(run.status, "completed");
  return run;
}

test("scheduled inputs persist source choices and execute explicitly enabled tools after restart", async t => {
  const requests: CompletionRequest[] = [];
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "普通模型" }, { id: "persistent-model", name: "常驻模型" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(request) {
      requests.push(request);
      const base = { providerId: config.id, model: request.model };
      const input = request.messages.at(-1);
      if (input?.role === "user" && typeof input.content === "string" && input.content.split("\n").at(-1) === "读取时间") {
        yield { type: "done", result: { ...base, finishReason: "tool-calls", message: { role: "assistant", content: [
          { type: "tool-call", id: "scheduled-clock", name: "get_backend_time", arguments: {} },
        ] } } };
        return;
      }
      yield { type: "done", result: {
        ...base, finishReason: "stop",
        message: { role: "assistant", content: [{ type: "text", text: "完成" }] },
      } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  const { provider, policy } = await configureChat(models);
  const persistentPolicy = await models.savePolicy({ name: "常驻策略", providerId: provider.id, model: "persistent-model", parameters: {} });
  await models.setUsage("persistent-chat", { primaryPolicyId: persistentPolicy.id });

  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/scheduled-chat-"));
  const database = resolve(directory, "alice.sqlite");
  const profiles = new FileContextProfileStore(resolve(directory, "context-profiles.json"));
  const clock = registerBackendTimeTool();
  const readTime = t.mock.fn(async () => textToolResult("模拟后端时间"));
  const tools = [{ ...clock, tool: { ...clock.tool, execute: readTime } }];
  const open = async () => {
    const storage = openSqliteStorage(database);
    const context = new ContextService({ catalog: storage.contextCatalog, profiles, tools });
    await context.initialize();
    const runtime = createPiRuntime();
    const sessions = new RunService({ store: storage.chat, models, runtime, context });
    const persistent = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
    return { storage, context, sessions, persistent, chats: scheduledChatAdapter(sessions, persistent), async close() {
      await Promise.all([sessions.stop(), persistent.stop()]);
      storage.close();
    } };
  };
  let services = await open();
  t.after(async () => {
    await services.close();
    await rm(directory, { recursive: true, force: true });
  });
  await services.context.saveProfile("session-chat", { history: { enabled: false, userImages: 3, toolImages: 1 }, items: { } });
  await services.context.saveProfile("persistent-chat", { items: {
    "rule.system-prompt": false, "rule.message-time": 2, "tool.backend-time": false,
  } });
  await services.context.saveProfile("scheduled-task", { items: { "rule.system-prompt": false, "rule.message-time": 2 } });
  const conversationId = services.sessions.createConversation().id;
  assert.equal(services.sessions.hasConversation(conversationId), true);
  assert.equal(services.sessions.hasConversation(randomUUID()), false);
  const manual = await complete(services.sessions.submit(conversationId, { requestId: randomUUID(), text: "手动消息" }), services.sessions);
  assert.equal(manual.scheduledTask, undefined);
  assert.deepEqual(requests.at(-1)?.tools?.map(tool => tool.name), ["get_backend_time"]);
  const persistentManual = await complete(services.persistent.submit({ requestId: randomUUID(), text: "常驻历史" }), services.persistent);

  const scheduledTask: ScheduledTaskSource = {
    planId: randomUUID(), runId: randomUUID(), planName: "发送早报", scheduledAt: Date.UTC(2026, 11, 4, 1), retryOfRunId: null,
  };
  const sessionInput = { requestId: scheduledTask.runId, text: "早报指令" };
  const sessionRun = await complete(services.chats.submit(conversationId, sessionInput.text, scheduledTask), services.sessions);
  assert.deepEqual(sessionRun.scheduledTask, scheduledTask);
  assert.equal(sessionRun.policy?.id, policy.id);
  assert.deepEqual(requests.at(-1)?.tools ?? [], []);
  const userInputs = () => requests.at(-1)?.messages.flatMap(message =>
    message.role === "user" && typeof message.content === "string" ? [message.content] : []);
  const scheduledMessage = userInputs()?.at(-1);
  assert.match(scheduledMessage ?? "", /发送早报[\s\S]*2026-12-04T01:00:00.000Z[\s\S]*"retry":false[\s\S]*"timestamp":[\s\S]*【输入内容】\n早报指令$/);
  assert.equal(userInputs()?.[0], "手动消息");
  assert.ok(!requests.at(-1)?.messages.some(message => message.role === "system"));
  assert.equal(services.chats.submit(conversationId, sessionInput.text, scheduledTask).id, sessionRun.id);
  assert.throws(() => services.sessions.submit(conversationId, sessionInput), /请求标识已用于其他内容/);

  await services.context.saveProfile("scheduled-task", { history: { enabled: false, userImages: 3, toolImages: 1 }, items: { "rule.system-prompt": true, "rule.message-time": 0 } });
  const retry = { ...scheduledTask, runId: randomUUID(), retryOfRunId: scheduledTask.runId };
  const persistentInput = { requestId: retry.runId, text: "补发指令" };
  const persistentRun = await complete(services.chats.submit("persistent-chat", persistentInput.text, retry), services.persistent);
  assert.deepEqual(persistentRun.scheduledTask, retry);
  assert.equal(persistentRun.policy?.id, persistentPolicy.id);
  assert.deepEqual(requests.at(-1)?.tools ?? [], []);
  assert.equal(requests.at(-1)?.messages[0]?.content, basePrompt);
  assert.equal(userInputs()?.length, 1);
  assert.match(userInputs()?.[0] ?? "", /"retry":true[\s\S]*【输入内容】\n补发指令$/);
  assert.doesNotMatch(userInputs()?.[0] ?? "", /"timestamp"/);

  await services.context.saveProfile("scheduled-task", { items: {
    "rule.input-source": false, "tool.backend-time": true,
  } });
  const omittedSource = { ...scheduledTask, runId: randomUUID(), planName: "来源已关闭的计划" };
  const omittedText = "仅发送指令原文";
  const omittedRun = await complete(services.chats.submit(conversationId, omittedText, omittedSource), services.sessions);
  assert.deepEqual(omittedRun.scheduledTask, omittedSource);
  assert.deepEqual(userInputs(), [omittedText]);

  await services.close();
  services = await open();
  assert.deepEqual(services.context.profile("scheduled-task").items, {
    "rule.system-prompt": true,
    "rule.input-source": false, "rule.message-time": 0, "tool.backend-time": true,
  });
  assert.deepEqual(services.sessions.findRequest(conversationId, sessionInput.requestId)?.scheduledTask, scheduledTask);
  assert.deepEqual(services.sessions.findRequest(conversationId, omittedSource.runId)?.scheduledTask, omittedSource);
  assert.deepEqual(services.persistent.findRequest(persistentInput.requestId)?.scheduledTask, retry);
  assert.equal(services.chats.findRequest(conversationId, manual.requestId), undefined);
  assert.equal(services.chats.findRequest("persistent-chat", persistentManual.requestId), undefined);
  assert.equal(services.chats.findRequest(conversationId, sessionInput.requestId)?.id, sessionRun.id);
  assert.equal(services.chats.findRequest("persistent-chat", persistentInput.requestId)?.id, persistentRun.id);

  // Retrying with an existing manual message's requestId must fail with request-conflict instead of adopting that chat run.
  let now = Date.UTC(2026, 11, 4, 2);
  const scheduler = new ScheduledTaskService({ store: services.storage.scheduledTasks, chats: services.chats, now: () => now });
  t.after(() => scheduler.stop());
  const plan = scheduler.savePlan({
    name: "冲突测试",
    schedule: { kind: "once", at: now + 1_000, timezone: "Asia/Shanghai" },
    action: { kind: "llm", text: "手动消息", target: { kind: "existing-session", sessionId: conversationId } },
  });
  scheduler.setEnabled(plan.id, false);
  scheduler.start();
  const failedRun = {
    id: randomUUID(), planId: plan.id, planName: plan.name, action: plan.action, scheduledAt: now, createdAt: now,
    startedAt: null, finishedAt: now, retryOfRunId: null, status: "skipped" as const, chatScope: conversationId, chatRunId: null,
    scriptResult: null, reason: { code: "missed-on-restart", message: "错过" }, failureSeenAt: null,
  };
  services.storage.scheduledTasks.addRun(failedRun);
  const acceptedRetry = scheduler.retry(failedRun.id, manual.requestId);
  await Promise.resolve();
  const collidedRetry = scheduler.run(acceptedRetry.id);
  assert.equal(collidedRetry.status, "failed");
  assert.equal(collidedRetry.reason?.code, "request-conflict");
  assert.equal(collidedRetry.chatRunId, null);
  const restoredConversation = services.sessions.conversation(conversationId);
  assert.deepEqual(restoredConversation.runs.map(run => run.scheduledTask), [undefined, scheduledTask, omittedSource]);
  const restoredInputs = restoredConversation.messages.filter(message => message.role === "user");
  assert.deepEqual(restoredInputs.map(message => message.text), ["手动消息", sessionInput.text, omittedText]);
  assert.equal(restoredInputs.at(-1)?.userPrefix, undefined);
  assert.deepEqual(services.persistent.detail().entries.at(-1), {
    text: persistentInput.text, run: persistentRun,
    userPrefix: {
      temporary: [],
      permanent: [{
        ruleId: "rule.input-source", displayName: "输入来源", position: 0,
        data: { scheduledTask: { planName: retry.planName, scheduledAt: new Date(retry.scheduledAt).toISOString(), retry: true } },
      }],
    },
  });

  const clockStart = requests.length;
  const clockSource = { ...scheduledTask, runId: randomUUID() };
  const clockRun = await complete(services.chats.submit("persistent-chat", "读取时间", clockSource), services.persistent);
  const clockRequests = requests.slice(clockStart);
  assert.equal(clockRun.turns, 2);
  assert.equal(readTime.mock.callCount(), 1);
  assert.deepEqual(clockRequests.map(request => request.tools?.map(tool => tool.name)), [["get_backend_time"], ["get_backend_time"]]);
  assert.equal(clockRequests[0]?.messages[0]?.content, basePrompt);
  assert.equal(clockRequests[1]?.messages.at(-1)?.role, "tool");
  assert.equal(clockRequests[1]?.messages.at(-1)?.content, "模拟后端时间");

  await services.context.saveProfile("session-chat", { history: { enabled: true, userImages: 3, toolImages: 1 }, items: { "rule.input-source": false, "rule.message-time": 0 } });
  await complete(services.sessions.submit(conversationId, { requestId: randomUUID(), text: "继续" }), services.sessions);
  assert.deepEqual(requests.at(-1)?.tools?.map(tool => tool.name), ["get_backend_time"]);
  assert.deepEqual(userInputs(), ["手动消息", scheduledMessage, omittedText, "继续"]);
});

test("a scheduled chat interrupted by backend shutdown can be resent after restart", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  let submissions = 0;
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "普通模型" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(_request, options) {
      if (++submissions === 1) {
        started.resolve();
        await new Promise<void>(resolve => {
          if (options?.signal?.aborted) { resolve(); return; }
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      yield { type: "done", result: {
        providerId: config.id, model: "test-model", finishReason: "stop",
        message: { role: "assistant", content: [{ type: "text", text: "完成" }] },
      } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  await configureChat(models);

  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/scheduled-shutdown-"));
  const database = resolve(directory, "alice.sqlite");
  const profiles = new FileContextProfileStore(resolve(directory, "context-profiles.json"));
  let now = Date.UTC(2026, 11, 4, 3);
  const open = async () => {
    const storage = openSqliteStorage(database);
    const context = new ContextService({ catalog: storage.contextCatalog, profiles, tools: [] });
    await context.initialize();
    const runtime = createPiRuntime();
    const sessions = new RunService({ store: storage.chat, models, runtime, context });
    const persistent = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
    const scheduler = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(sessions, persistent), now: () => now });
    return { storage, sessions, persistent, scheduler };
  };
  let app = await open();
  t.after(async () => {
    await Promise.all([app.scheduler.stop(), app.sessions.stop(), app.persistent.stop()]);
    app.storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const conversationId = app.sessions.createConversation().id;
  const plan = app.scheduler.savePlan({
    name: "停机对账",
    schedule: { kind: "once", at: now + 1_000, timezone: "Asia/Shanghai" },
    action: { kind: "llm", text: "运行中停机", target: { kind: "existing-session", sessionId: conversationId } },
  });
  app.scheduler.start();
  now += 1_000;
  t.mock.timers.tick(1);
  const [original] = app.scheduler.runs({ page: 1 }).items;
  assert.ok(original);
  assert.equal(original.planId, plan.id);
  assert.equal(original.status, "running");
  assert.ok(original.chatRunId);
  await started.promise;

  // Mirror src/backend/main.ts shutdown ordering: stop scheduler and chat services concurrently.
  await Promise.all([app.scheduler.stop(), app.sessions.stop(), app.persistent.stop()]);
  assert.equal(app.sessions.run(original.chatRunId).status, "interrupted");
  app.storage.close();

  app = await open();
  app.scheduler.start();
  const reconciled = app.scheduler.run(original.id);
  assert.equal(reconciled.status, "interrupted");
  assert.equal(reconciled.chatRunId, original.chatRunId);
  assert.equal(reconciled.reason?.code, "interrupted");
  assert.equal(app.scheduler.summary().hasUnreadFailures, true);
  const resent = app.scheduler.retry(reconciled.id, randomUUID());
  assert.equal(resent.retryOfRunId, original.id);
  assert.equal(resent.chatScope, conversationId);
  assert.ok(resent.chatRunId);
  await complete({ id: resent.chatRunId }, app.sessions);
  assert.equal(app.scheduler.run(resent.id).status, "completed");
});
