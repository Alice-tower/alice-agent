import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { API_VERSION, CLIENT_SESSION_HEADER, ContextCatalogItemSchema, ContextPreviewSchema, isRunActive, type ContextPreviewInput, type ExecutionSnapshot, type UserMessagePrefixPart } from "../../src/api/contracts.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { scheduledChatAdapter } from "../../src/backend/scheduled-chat.ts";
import { ContextService, formatUserMessage, type StoredContextProfile } from "../../src/context/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { ProviderRegistry, type CompletionRequest } from "../../src/provider/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { ScheduledTaskService } from "../../src/scheduled-tasks/index.ts";
import { FileContextProfileStore, openSqliteStorage } from "../../src/storage/index.ts";
import { registerBackendTimeTool, textToolResult } from "../../src/tools/index.ts";
import { mockCatalog, mockContext } from "./context-fixture.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

const retiredTimeRule = "rule.current-time";
const timeTool = "tool.backend-time";
const systemRule = "rule.system-prompt";
const historyRule = "rule.history";
const inputSource = "rule.input-source";
const messageTime = "rule.message-time";
const basePrompt = "你是用户的私人助理。请用中文简洁回答。";
const history = { enabled: true, userImages: 3, toolImages: 1 };
const defaults = { [systemRule]: true, [inputSource]: true, [messageTime]: 0, [timeTool]: true };
const scheduledDefaults = { ...defaults, [timeTool]: false };
const disabled = { history: { ...history, enabled: false }, items: {
  [systemRule]: false, [inputSource]: false, [messageTime]: 0, [timeTool]: false,
} };
const replay = { history, items: { ...disabled.items, [systemRule]: true } };

function withTimestamp(text: string, createdAt: number): string {
  return `【系统注入】\n{"timestamp":"${new Date(createdAt).toISOString()}"}\n\n【输入内容】\n${text}`;
}

test("context choices reach both chat entry points, stay fixed within a task, and survive reload", { timeout: 10_000 }, async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/context-"));
  const storage = openSqliteStorage(resolve(directory, "alice.sqlite"));
  const profilePath = resolve(directory, "context-profiles.json");
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const requests: CompletionRequest[] = [];
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "Test" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(request) {
      requests.push(request);
      const base = { providerId: config.id, model: request.model };
      if (requests.length === 1) {
        reached.resolve();
        await resume.promise;
        yield { type: "done", result: { ...base, finishReason: "tool-calls", message: { role: "assistant", content: [
          { type: "tool-call", id: "clock", name: "get_backend_time", arguments: {} },
        ] } } };
        return;
      }
      yield { type: "done", result: { ...base, finishReason: "stop", message: { role: "assistant", content: [{ type: "text", text: "完成" }] } } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  const { policy } = await configureChat(models);
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const clock = registerBackendTimeTool();
  const readTime = t.mock.fn(async () => textToolResult("模拟时间结果"));
  const context = new ContextService({
    catalog: storage.contextCatalog, profiles: new FileContextProfileStore(profilePath),
    tools: [{ ...clock, tool: { ...clock.tool, execute: readTime } }],
  });
  await context.initialize();
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const scheduledTasks = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(service, persistentChat) });
  const token = "context-test-access-token-123";
  const server = createBackendServer({ token, service, persistentChat, models, context, scheduledTasks });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new BackendClient({ baseUrl, token });
  t.after(async () => {
    resume.resolve();
    await client.close();
    await Promise.all([service.stop(), persistentChat.stop(), scheduledTasks.stop()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const connected = await client.connect();
  assert.equal(connected.status, "connected");
  const request = (path: string, data?: unknown, method = data === undefined ? "GET" : "PUT") => fetch(`${baseUrl}/api/v${API_VERSION}/context/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: connected.credential, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const preview = async (input: ContextPreviewInput) => {
    const response = await request("preview", input, "POST");
    const result: unknown = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return ContextPreviewSchema.parse(result);
  };
  const catalog = await request("catalog");
  assert.equal(catalog.status, 200);
  const items = ContextCatalogItemSchema.array().parse(await catalog.json());
  assert.deepEqual(items.map(item => [item.kind, item.id, item.configType]), [
    ["system-prompt", systemRule, "boolean"],
    ["conversation-history", historyRule, "boolean"],
    ["user-prefix", inputSource, "boolean"], ["user-prefix", messageTime, "integer"],
    ["tool", timeTool, "boolean"],
  ]);
  assert.equal(items.find(item => item.id === inputSource)?.displayName, "输入来源");
  assert.equal(items.find(item => item.id === historyRule)?.sortOrder, undefined);
  assert.deepEqual(await (await request("profiles/session-chat")).json(), { usage: "session-chat", history, items: defaults });
  assert.deepEqual(await (await request("profiles/scheduled-task")).json(), { usage: "scheduled-task", history, items: scheduledDefaults });
  const scheduledSelection = {
    history: disabled.history, items: { ...defaults, [systemRule]: false, [inputSource]: false, [messageTime]: 2 },
  };
  const saveSchedule = await request("profiles/scheduled-task", scheduledSelection);
  assert.equal(saveSchedule.status, 200);
  assert.deepEqual(await saveSchedule.json(), { usage: "scheduled-task", ...scheduledSelection });
  for (const invalid of [
    { items: { [timeTool]: 1 } },
    { items: { [inputSource]: 1 } },
    { items: { [messageTime]: true } },
    { items: { [messageTime]: 5 } },
    { items: { [retiredTimeRule]: true } },
    { items: { "tool.missing": true } },
  ]) {
    assert.equal((await request("profiles/session-chat", invalid)).status, 400);
    assert.equal((await request("profiles/scheduled-task", invalid)).status, 400);
    assert.equal((await request("preview", { usage: "session-chat", ...invalid }, "POST")).status, 400);
  }
  assert.equal((await request("catalog/tool.missing", { displayName: "不存在", sortOrder: 0 })).status, 404);
  assert.equal((await request(`catalog/${historyRule}`, { displayName: "会话记录", sortOrder: -100.5 })).status, 400);
  assert.equal((await request(`catalog/${historyRule}`, { displayName: "会话记录", sortOrder: -100 })).status, 400);
  const updatedHistory = await request(`catalog/${historyRule}`, { displayName: "会话记录" });
  assert.equal(updatedHistory.status, 200);
  const historyItem = ContextCatalogItemSchema.parse(await updatedHistory.json());
  assert.equal(historyItem.displayName, "会话记录");
  assert.equal(historyItem.sortOrder, undefined);
  assert.equal((await request(`catalog/${timeTool}`, { displayName: "后台时钟", sortOrder: -30 })).status, 200);
  assert.equal((await request("catalog/rule.history", { displayName: "会话历史", content: "拒绝" })).status, 400);
  assert.equal((await request("catalog/rule.history", undefined, "DELETE")).status, 404);
  assert.equal((await request("catalog/tool.backend-time", undefined, "DELETE")).status, 404);
  for (const input of [
    { displayName: " ", content: "正文" }, { displayName: "空", content: " \n " },
    { displayName: "过长", content: "a".repeat(256 * 1024 + 1) }, { displayName: "无效", content: "\ud800" },
    { displayName: "无效", content: "正文", id: systemRule },
  ]) {
    assert.equal((await request("catalog/system-prompts", input, "POST")).status, 400);
  }
  const style = "  先给结论。\n\n<保持原文>  ";
  const created = await client.createSystemPrompt({ displayName: "风格", content: style });
  assert.equal(created.kind, "system-prompt");
  assert.equal(created.content, style);
  const styleId = created.id;
  for (const usage of ["session-chat", "persistent-chat", "scheduled-task"] as const) {
    assert.equal(context.profile(usage).items[styleId], false);
  }
  const beforeOrder = ContextCatalogItemSchema.array().parse(await (await request("catalog")).json());
  assert.deepEqual(beforeOrder.map(item => item.id), [systemRule, styleId, historyRule, inputSource, messageTime, timeTool]);
  const orderPath = "catalog/groups/system-prompt";
  for (const itemIds of [[styleId, historyRule], [systemRule, systemRule], [systemRule]]) {
    assert.equal((await request(orderPath, { itemIds })).status, 400);
    assert.deepEqual(context.catalog(), beforeOrder);
  }
  const order = { itemIds: [styleId, systemRule] };
  const savedOrder = await request(orderPath, order);
  assert.equal(savedOrder.status, 200);
  const reordered = ContextCatalogItemSchema.array().parse(await savedOrder.json());
  assert.deepEqual(reordered.slice(0, 2).map(item => [item.id, item.sortOrder]), [[styleId, 1], [systemRule, 2]]);
  assert.deepEqual(reordered.slice(2), beforeOrder.slice(2));
  assert.deepEqual(await (await request(orderPath, order)).json(), reordered);
  const conversation = await client.createConversation();
  const draft = { ...defaults, [styleId]: true, [messageTime]: 1 };
  const previewTarget = { usage: "session-chat" as const, history: disabled.history, items: draft, conversationId: conversation.id };
  const previewInput = { ...previewTarget, userMessage: "查时间" };
  const assembled = await preview(previewInput);
  assert.deepEqual(assembled.sections.map(section => [section.id, section.status]), [
    [styleId, "applied"], [systemRule, "applied"], [historyRule, "disabled"],
    [inputSource, "no-content"], [messageTime, "applied"], [timeTool, "applied"],
  ]);
  assert.equal(assembled.userMessage, withTimestamp("查时间", assembled.evaluatedAt));
  const timestampSection = assembled.sections.find(section => section.id === messageTime);
  assert.equal(timestampSection?.lifetime, "temporary");
  assert.deepEqual(JSON.parse(timestampSection?.text ?? "null"), { timestamp: new Date(assembled.evaluatedAt).toISOString() });
  assert.equal((await request("preview", { ...previewInput, itemId: timeTool }, "POST")).status, 400);
  const historyReader = t.mock.method(storage.chat, "contextHistory");
  const gapReader = t.mock.method(storage.chat, "latestInputAt");
  const single = await preview({ ...previewTarget, itemId: timeTool, history, items: { ...draft, [messageTime]: 3 } });
  assert.equal(historyReader.mock.callCount(), 0);
  assert.equal(gapReader.mock.callCount(), 0);
  historyReader.mock.restore();
  gapReader.mock.restore();
  assert.deepEqual(single.sections, assembled.sections.filter(section => section.id === timeTool));
  assert.equal(single.sections[0]?.displayName, "后台时钟");
  assert.deepEqual(context.profile("session-chat").items, { ...defaults, [styleId]: false });
  assert.equal(service.conversation(conversation.id).runs.length, 0);
  assert.equal(requests.length, 0);
  assert.equal(readTime.mock.callCount(), 0);
  assert.equal((await request("preview", { ...previewInput, conversationId: randomUUID() }, "POST")).status, 404);
  assert.equal((await request("profiles/session-chat", { items: draft })).status, 200);
  const firstInput = { requestId: randomUUID(), text: "查时间" };
  const first = await client.submit(conversation.id, firstInput);
  assert.deepEqual(first.userPrefix, {
    temporary: [{ ruleId: messageTime, displayName: "消息时间", position: 0, data: { timestamp: new Date(first.createdAt).toISOString() } }],
    permanent: [],
  });
  await reached.promise;
  await client.saveContextCatalogItem(styleId, { displayName: "新风格", content: "后续任务" });
  await client.deleteSystemPrompt(styleId);
  assert.equal((await request(`catalog/${styleId}`, undefined, "DELETE")).status, 404);
  assert.equal((await request("profiles/session-chat", { items: draft })).status, 400);
  const saves = await Promise.all([
    request("profiles/session-chat", disabled), request("profiles/persistent-chat", { items: { ...replay.items, [messageTime]: 2 } }),
  ]);
  assert.deepEqual(saves.map(response => response.status), [200, 200]);
  const rename = await request(`catalog/${messageTime}`, { displayName: "后端消息时间" });
  assert.equal(rename.status, 200);
  const renamedTime = ContextCatalogItemSchema.parse(await rename.json());
  const retry = await client.submit(conversation.id, firstInput);
  assert.equal(retry.id, first.id);
  assert.deepEqual(retry.userPrefix, first.userPrefix);
  const firstHistory = (await client.conversation(conversation.id)).messages.find(message => message.role === "user");
  assert.deepEqual(firstHistory, {
    id: first.id, runId: first.id, createdAt: first.createdAt, role: "user", text: firstInput.text, userPrefix: first.userPrefix,
  });
  resume.resolve();
  await client.follow({ scope: "conversation", id: first.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(service.run(first.id).status, "completed");
  assert.equal(service.run(first.id).turns, 2);
  assert.equal(requests[1]?.messages.at(-1)?.role, "tool");
  assert.equal(readTime.mock.callCount(), 1);
  const previewedSystemPrompt = assembled.sections.filter(section => section.kind === "system-prompt").map(section => section.text).join("\n\n");
  assert.equal(requests[0]?.messages[0]?.content, previewedSystemPrompt);
  assert.deepEqual(JSON.parse(single.sections[0]?.text ?? "null"), requests[0]?.tools?.[0]);
  assert.equal(requests[0]?.messages[0]?.content, `${style}\n\n${basePrompt}`);
  assert.deepEqual(requests[1]?.messages[0], requests[0]?.messages[0]);
  for (const round of requests.slice(0, 2)) {
    assert.deepEqual(round.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("查时间", first.createdAt)]);
  }
  assert.ok(!storage.chat.history(conversation.id).some(message => message.role === "system"));
  const scheduledAt = Date.now() + 60 * 60_000;
  const plan = scheduledTasks.savePlan({
    name: "预览早报",
    action: { kind: "llm", text: "生成摘要", target: { kind: "existing-session", sessionId: conversation.id } },
    schedule: { kind: "once", at: scheduledAt, timezone: "Asia/Shanghai" },
  });
  const scheduledDraft = { history, usage: "scheduled-task" as const, items: { ...scheduledDefaults, [messageTime]: 4 } };
  const withoutPlan = await preview(scheduledDraft);
  assert.deepEqual(withoutPlan.sections.filter(section => section.status === "target-required").map(section => section.id),
    [historyRule, inputSource, messageTime]);
  assert.equal(withoutPlan.userMessage, undefined);
  const scheduled = await preview({ ...scheduledDraft, scheduledPlanId: plan.id });
  assert.equal(scheduled.evaluatedAt, scheduledAt);
  const scheduledSections = new Map(scheduled.sections.map(section => [section.id, section]));
  const source = { scheduledTask: { planName: plan.name, scheduledAt: new Date(scheduledAt).toISOString(), retry: false } };
  assert.deepEqual(JSON.parse(scheduledSections.get(inputSource)?.text ?? "null"), source);
  assert.deepEqual(JSON.parse(scheduledSections.get(historyRule)?.text ?? "null"), storage.chat.history(conversation.id));
  assert.equal(scheduled.userMessage, formatUserMessage("生成摘要", [
    { ruleId: inputSource, position: 0, data: source },
    { ruleId: messageTime, position: 1, data: { timestamp: new Date(scheduledAt).toISOString() } },
  ]));
  assert.deepEqual(context.profile("scheduled-task").items, scheduledSelection.items);
  assert.equal(service.conversation(conversation.id).runs.length, 1);
  const gap = await preview({ ...previewTarget, itemId: messageTime, items: { ...defaults, [messageTime]: 3 } });
  assert.equal(gap.sections[0]?.status, "gap-not-met");
  const second = await client.submit(conversation.id, { requestId: randomUUID(), text: "接着说" });
  assert.equal(second.userPrefix, undefined);
  await client.follow({ scope: "conversation", id: second.id }, AbortSignal.timeout(3000), () => {});
  const thirdInput = { requestId: randomUUID(), text: "常驻会话" };
  const third = await client.submitPersistentChat(thirdInput);
  assert.deepEqual(third.userPrefix, {
    temporary: [],
    permanent: [{ ruleId: messageTime, displayName: "后端消息时间", position: 0, data: { timestamp: new Date(third.createdAt).toISOString() } }],
  });
  await client.follow({ scope: "persistent-chat", id: third.id }, AbortSignal.timeout(3000), () => {});
  assert.equal((await request("profiles/persistent-chat", replay)).status, 200);
  const persistentRetry = await client.submitPersistentChat(thirdInput);
  assert.equal(persistentRetry.id, third.id);
  assert.deepEqual(persistentRetry.userPrefix, third.userPrefix);
  const fourth = await client.submitPersistentChat({ requestId: randomUUID(), text: "继续常驻会话" });
  assert.equal(fourth.userPrefix, undefined);
  await client.follow({ scope: "persistent-chat", id: fourth.id }, AbortSignal.timeout(3000), () => {});
  assert.deepEqual(requests.map(request => (request.tools ?? []).map(tool => tool.name)), [["get_backend_time"], ["get_backend_time"], [], [], []]);
  assert.equal(requests[3]?.messages[0]?.content, basePrompt);
  assert.deepEqual(requests[2]?.messages, [{ role: "user", content: "接着说" }]);
  assert.deepEqual(storage.chat.history(conversation.id).filter(message => message.role === "user").map(message => message.content), ["查时间", "接着说"]);
  assert.deepEqual(requests[3]?.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("常驻会话", third.createdAt)]);
  assert.deepEqual(requests[4]?.messages.map(message => message.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(requests[4]?.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("常驻会话", third.createdAt), "继续常驻会话"]);
  const persistentEntries = (await client.persistentChat()).entries;
  assert.deepEqual(persistentEntries.map(entry => entry.text), ["常驻会话", "继续常驻会话"]);
  assert.deepEqual(persistentEntries.map(entry => entry.userPrefix), [third.userPrefix, undefined]);
  assert.deepEqual(await client.requestRecords(conversation.id), []);
  assert.deepEqual(await client.requestRecords("persistent-chat"), []);

  const restored = new ContextService({ catalog: storage.contextCatalog, profiles: new FileContextProfileStore(profilePath), tools: [registerBackendTimeTool()] });
  await restored.initialize();
  assert.deepEqual(restored.profile("session-chat"), { usage: "session-chat", ...disabled });
  assert.deepEqual(restored.profile("persistent-chat"), { usage: "persistent-chat", ...replay });
  assert.deepEqual(restored.profile("scheduled-task"), { usage: "scheduled-task", ...scheduledSelection });
  assert.deepEqual(restored.catalog(), reordered.filter(item => item.id !== styleId).map(item => item.id === messageTime ? renamedTime : item));
  assert.deepEqual(restored.catalog().find(item => item.id === historyRule), historyItem);
  const restoredTool = restored.catalog().find(item => item.id === timeTool);
  assert.ok(restoredTool);
  assert.equal(restoredTool.displayName, "后台时钟");
  assert.equal(restoredTool.sortOrder, -30);
});

test("gap modes measure task inputs per conversation and replay permanent timestamps after reopening", { timeout: 10_000 }, async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/context-gap-"));
  const path = resolve(directory, "alice.sqlite");
  const profiles = new FileContextProfileStore(resolve(directory, "context-profiles.json"));
  const start = Date.UTC(2026, 10, 28, 4);
  const halfHour = 30 * 60_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const timeToolRegistration = registerBackendTimeTool();
  const tools = [{ ...timeToolRegistration, tool: { ...timeToolRegistration.tool, execute: async () => {
    now += 20 * 60_000;
    return textToolResult("工具原文");
  } } }];
  const requests: CompletionRequest[] = [];
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "Test" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(request) {
      requests.push(request);
      const base = { providerId: config.id, model: request.model };
      if (request.messages.at(-1)?.content === "查时间") {
        yield { type: "done", result: { ...base, finishReason: "tool-calls", message: { role: "assistant", content: [
          { type: "tool-call", id: "clock", name: "get_backend_time", arguments: {} },
        ] } } };
        return;
      }
      yield { type: "done", result: { ...base, finishReason: "stop", message: { role: "assistant", content: [{ type: "text", text: "完成" }] } } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  const { policy } = await configureChat(models);
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  let storage = openSqliteStorage(path);
  const context = new ContextService({ catalog: storage.contextCatalog, profiles, tools });
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  let restored: PersistentChatService | undefined;
  t.after(async () => {
    await Promise.all([service.stop(), persistentChat.stop(), restored?.stop()]);
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  await context.initialize();
  await context.saveProfile("session-chat", { history: disabled.history, items: { [messageTime]: 3 } });
  await context.saveProfile("persistent-chat", { items: { [messageTime]: 4, [timeTool]: false } });

  async function complete(run: ExecutionSnapshot, runner: RunService | PersistentChatService) {
    const signal = AbortSignal.timeout(3000);
    while (isRunActive(run.status) && !signal.aborted) run = await runner.waitForUpdate(run.id, run.updatedAt, signal);
    assert.equal(run.status, "completed");
    return run;
  }

  const conversation = service.createConversation();
  const submit = (text: string, id = conversation.id) => complete(service.submit(id, { requestId: randomUUID(), text }), service);
  const userInputs = () => requests.at(-1)?.messages.filter(message => message.role === "user").map(message => message.content);
  await submit("查时间");
  assert.deepEqual(userInputs(), ["查时间"]);
  assert.equal(requests.at(-1)?.messages.at(-1)?.content, "工具原文");
  assert.equal(now, start + 20 * 60_000);
  assert.equal(storage.chat.latestInputAt(conversation.id), start);

  now = start + halfHour + 1;
  const input = { requestId: randomUUID(), text: "临时前置" };
  const submission = service.submit(conversation.id, input);
  const temporary = await complete(submission, service);
  assert.deepEqual(submission.userPrefix?.temporary[0]?.data, { timestamp: new Date(temporary.createdAt).toISOString() });
  assert.deepEqual(userInputs(), [withTimestamp(input.text, temporary.createdAt)]);
  assert.deepEqual(storage.chat.history(conversation.id).filter(message => message.role === "user").map(message => message.content), ["查时间", input.text]);

  now += halfHour - 1;
  assert.deepEqual(service.submit(conversation.id, input), { ...temporary, userPrefix: submission.userPrefix });
  assert.equal(storage.chat.latestInputAt(conversation.id), temporary.createdAt);
  now++;
  await submit("恰好半小时");
  assert.deepEqual(userInputs(), ["恰好半小时"]);

  now += halfHour + 1;
  await submit("其他会话首条", service.createConversation().id);
  assert.deepEqual(userInputs(), ["其他会话首条"]);
  await submit("原会话续接");
  assert.deepEqual(userInputs(), [withTimestamp("原会话续接", now)]);

  now += halfHour + 1;
  await complete(persistentChat.submit({ requestId: randomUUID(), text: "常驻首条" }), persistentChat);
  assert.deepEqual(userInputs(), ["常驻首条"]);
  now += halfHour + 1;
  const permanent = withTimestamp("永久前置", now);
  const permanentSubmission = persistentChat.submit({ requestId: randomUUID(), text: "永久前置" });
  await complete(permanentSubmission, persistentChat);
  assert.deepEqual(userInputs(), ["常驻首条", permanent]);

  await Promise.all([service.stop(), persistentChat.stop()]);
  storage.close();
  storage = openSqliteStorage(path);
  const restoredContext = new ContextService({ catalog: storage.contextCatalog, profiles, tools });
  await restoredContext.initialize();
  assert.equal(restoredContext.profile("session-chat").items[messageTime], 3);
  assert.equal(restoredContext.profile("persistent-chat").items[messageTime], 4);
  restored = new PersistentChatService({ store: storage.persistentChat, models, runtime, context: restoredContext });
  assert.deepEqual(restored.detail().entries.at(-1)?.userPrefix, permanentSubmission.userPrefix);
  now += 60_000;
  await complete(restored.submit({ requestId: randomUUID(), text: "常驻续接" }), restored);
  assert.deepEqual(userInputs(), ["常驻首条", permanent, "常驻续接"]);
});

test("v14 fixed history migration preserves names, other ordering and per-usage options on restart", async t => {
  await mkdir("tmp", { recursive: true });
  const directory = await mkdtemp(resolve("tmp/history-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "alice.sqlite");
  const profilePath = resolve(directory, "context-profiles.json");
  openSqliteStorage(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      DROP TABLE context_history;
      CREATE TABLE legacy AS SELECT * FROM context_items;
      DROP TABLE context_items;
      CREATE TABLE context_items (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('system-prompt','conversation-history','user-prefix','tool')),
        config_type TEXT NOT NULL CHECK (config_type IN ('boolean','integer','string')),
        display_name TEXT NOT NULL, sort_order INTEGER NOT NULL,
        content TEXT CHECK (content IS NULL OR kind='system-prompt')
      ) STRICT;
      INSERT INTO context_items SELECT * FROM legacy;
      DROP TABLE legacy;
      INSERT OR REPLACE INTO context_items VALUES ('rule.history','conversation-history','boolean','往来图片',900,NULL),
        ('rule.input-source','user-prefix','boolean','来源',73,NULL);
      PRAGMA user_version=14;
    `);
  } finally { db.close(); }
  await writeFile(profilePath, JSON.stringify(["session-chat", "persistent-chat", "scheduled-task"].map(usage =>
    ({ version: 2, usage, items: { [historyRule]: usage !== "persistent-chat" } }))));
  const profiles = new FileContextProfileStore(profilePath);
  for (const first of [true, false]) {
    const storage = openSqliteStorage(path);
    try {
      const service = new ContextService({ profiles, catalog: storage.contextCatalog, tools: [] });
      await service.initialize();
      const fixed = service.catalog().find(item => item.id === historyRule)!;
      assert.equal(fixed.displayName, first ? "往来图片" : "历史回看");
      assert.equal(Object.hasOwn(fixed, "sortOrder"), false);
      assert.equal(service.catalog().find(item => item.id === inputSource)?.sortOrder, 73);
      assert.throws(() => service.editCatalogItem(historyRule, { displayName: "test", sortOrder: 1 }), /固定/);
      assert.throws(() => service.reorderCatalog("conversation-history", [historyRule]), /固定/);
      assert.deepEqual(service.profile("session-chat").history, history);
      assert.deepEqual(service.profile("persistent-chat").history, disabled.history);
      const scheduled = { ...history, userImages: "all", toolImages: "placeholder" } as const;
      assert.deepEqual(service.profile("scheduled-task").history, first ? history : scheduled);
      assert.ok((await profiles.load())?.every(p => p.version === 3 && !(historyRule in p.items)));
      if (first) {
        service.editCatalogItem(historyRule, { displayName: "历史回看" });
        await service.saveProfile("scheduled-task", { items: {}, history: scheduled });
      }
    } finally { storage.close(); }
  }
  const upgraded = new DatabaseSync(path);
  try {
    assert.equal(upgraded.prepare("SELECT id FROM context_items WHERE id='rule.history'").get(), undefined);
    for (const [id, kind] of [["rule.history", "tool"], ["new", "conversation-history"]]) {
      assert.throws(() => upgraded.prepare("INSERT INTO context_items VALUES (?,?,'boolean','test',0,NULL)").run(id!, kind!), /CHECK/);
    }
  } finally { upgraded.close(); }
});

test("old saved profiles ignore the retired time rule and keep the other selections", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/context-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profilePath = resolve(directory, "context-profiles.json");
  await writeFile(profilePath, JSON.stringify([
    { usage: "session-chat", ruleIds: [retiredTimeRule], toolIds: [] },
    { usage: "persistent-chat", ruleIds: [retiredTimeRule], toolIds: [timeTool], version: 1 },
  ]));
  const profiles = new FileContextProfileStore(profilePath);
  const storage = openSqliteStorage(":memory:");
  t.after(() => storage.close());
  const options = { profiles, tools: [registerBackendTimeTool()], catalog: storage.contextCatalog };
  const context = new ContextService(options);
  await context.initialize();
  assert.deepEqual(context.profile("session-chat"), { usage: "session-chat", history, items: { ...defaults, [timeTool]: false } });
  assert.deepEqual(context.profile("persistent-chat"), {
    usage: "persistent-chat", history: disabled.history, items: { ...disabled.items, [inputSource]: true, [timeTool]: true },
  });
  assert.ok(!context.catalog().some(item => item.id === retiredTimeRule));
  const saved = await profiles.load();
  assert.ok(saved?.filter(profile => profile.usage !== "scheduled-task")
    .every(profile => profile.version === 3 && profile.items[retiredTimeRule] === true));
  assert.equal(saved?.find(profile => profile.usage === "scheduled-task")?.version, 3);
  assert.deepEqual(context.profile("scheduled-task"), { usage: "scheduled-task", history, items: scheduledDefaults });

  const readPreviousInputAt = () => { throw new Error("Gap mode was disabled"); };
  const session = context.prepareRun({
    usage: "session-chat", userMessage: "继续", createdAt: 1, readPreviousInputAt,
    readHistory: () => ({ messages: [{ role: "user", content: "先前" }], runs: [] }),
  });
  assert.deepEqual(session.messages.map(message => message.role), ["system", "user", "user"]);
  assert.deepEqual(session.messages.slice(1).map(message => message.content), ["先前", "继续"]);
  assert.equal(session.messages[0]?.content, basePrompt);
  assert.equal(session.prepareContext, undefined);

  const persistent = context.prepareRun({
    usage: "persistent-chat", userMessage: "本轮", createdAt: 2, readPreviousInputAt,
    readHistory: () => { throw new Error("History was disabled"); },
  });
  assert.deepEqual(persistent.messages, [{ role: "user", content: "本轮" }]);
  assert.deepEqual(persistent.allowedTools, ["get_backend_time"]);
  assert.equal(persistent.prepareContext, undefined);
  await context.saveProfile("session-chat", disabled);
  const restored = new ContextService(options);
  await restored.initialize();
  assert.deepEqual(restored.profile("session-chat"), { usage: "session-chat", ...disabled });
});

test("a failed profile save keeps the committed selection and subsequent saves still work", async () => {
  let profiles: StoredContextProfile[] | undefined;
  let fail = false;
  const context = new ContextService({
    catalog: mockCatalog(),
    profiles: {
      load: async () => profiles,
      save: async next => {
        if (fail) throw new Error("File write failed");
        profiles = structuredClone(next.map(profile => ({ ...profile, version: 3 })));
      },
    },
    tools: [registerBackendTimeTool()],
  });
  await context.initialize();
  fail = true;
  await assert.rejects(context.saveProfile("session-chat", disabled), /File write failed/);
  assert.deepEqual(context.profile("session-chat").items, defaults);
  fail = false;
  assert.deepEqual(await context.saveProfile("session-chat", disabled), { usage: "session-chat", ...disabled });
});

for (const savedHistory of [undefined, false]) {
  test(`fills the scheduled profile defaults from ${savedHistory === undefined ? "missing" : "history-only"} settings and preserves existing choices`, async () => {
    const manual: StoredContextProfile[] = [
      { usage: "session-chat", items: { [messageTime]: 4 }, version: 2 },
      { usage: "persistent-chat", items: { [historyRule]: false, [timeTool]: true }, version: 2 },
    ];
    let profiles = [...manual];
    if (savedHistory !== undefined) profiles.push({ usage: "scheduled-task", items: { [historyRule]: savedHistory }, version: 2 });
    const options: ConstructorParameters<typeof ContextService>[0] = {
      catalog: mockCatalog(),
      profiles: {
        load: async () => profiles,
        save: async saved => { profiles = saved.map(profile => ({ ...profile, version: 3 })); },
      },
      tools: [registerBackendTimeTool()],
    };
    const initial = new ContextService(options);
    await initial.initialize();
    const restored = new ContextService(options);
    await restored.initialize();
    assert.ok(profiles.every(profile => profile.version === 3 && !Object.hasOwn(profile.items, historyRule)));
    assert.equal(restored.profile("session-chat").items[messageTime], 4);
    assert.equal(restored.profile("persistent-chat").history.enabled, false);
    assert.deepEqual(restored.profile("scheduled-task").items, scheduledDefaults);
    assert.equal(restored.profile("scheduled-task").history.enabled, savedHistory ?? true);
  });
}

test("all three usages apply the same rules with identical settings and input data", async () => {
  const context = await mockContext(undefined, [registerBackendTimeTool().tool]);
  const selection = { items: { ...scheduledDefaults, [messageTime]: 4 } };
  await Promise.all([
    context.saveProfile("session-chat", selection),
    context.saveProfile("persistent-chat", selection),
    context.saveProfile("scheduled-task", selection),
  ]);
  const createdAt = Date.UTC(2026, 11, 4, 1);
  const source = { source: { label: "测试入口" } };
  const task: Omit<Parameters<ContextService["prepareRun"]>[0], "usage"> = {
    userMessage: "同一条输入",
    createdAt,
    readInputSource: () => source,
    readHistory: () => ({
      messages: [{ role: "user", content: "同一条历史输入" }],
      runs: [{ runId: "1", inputPreview: "同一条历史输入", messageCount: 1 }],
    }),
    readPreviousInputAt: () => createdAt - 40 * 60_000,
  };
  const session = context.prepareRun({ ...task, usage: "session-chat" });
  const persistent = context.prepareRun({ ...task, usage: "persistent-chat" });
  const scheduled = context.prepareRun({ ...task, usage: "scheduled-task" });

  const ruleResults = (run: typeof session) => run.assembly.rules.filter(rule => rule.kind !== "tool").map(
    ({ id, value, applied }) => ({ id, value, applied }),
  );
  assert.deepEqual(ruleResults(session), [
    { id: systemRule, value: true, applied: true },
    { id: historyRule, value: true, applied: true },
    { id: inputSource, value: true, applied: true },
    { id: messageTime, value: 4, applied: true },
  ]);
  assert.deepEqual(ruleResults(persistent), ruleResults(session));
  assert.deepEqual(ruleResults(scheduled), ruleResults(session));
  assert.deepEqual(scheduled.assembly.userPrefix, session.assembly.userPrefix);
  assert.deepEqual(scheduled.assembly.historyRuns, session.assembly.historyRuns);
  assert.deepEqual(scheduled.assembly.inputGap, session.assembly.inputGap);

  const timestamp = new Date(createdAt).toISOString();
  const fields = { ...source, timestamp };
  assert.deepEqual(session.assembly.userPrefix, [
    { ruleId: inputSource, data: source, lifetime: "permanent" },
    { ruleId: messageTime, data: { timestamp }, lifetime: "permanent" },
  ]);
  assert.deepEqual(session.messages, [
    { role: "system", content: basePrompt },
    { role: "user", content: "同一条历史输入" },
    { role: "user", content: `【系统注入】\n${JSON.stringify(fields)}\n\n【输入内容】\n${task.userMessage}` },
  ]);
  assert.deepEqual(persistent.messages, session.messages);
  assert.deepEqual(scheduled.messages, session.messages);
});

test("the source rule is unapplied without source data and does not read it when disabled", async () => {
  const context = await mockContext();
  const task = {
    usage: "scheduled-task" as const,
    createdAt: 1,
    userMessage: "原文",
    readHistory: () => ({ messages: [], runs: [] }),
    readPreviousInputAt: () => undefined,
  };
  for (const run of [
    context.prepareRun(task),
    context.prepareRun({ ...task, readInputSource: () => undefined }),
  ]) {
    assert.equal(run.assembly.rules.find(rule => rule.id === inputSource)?.applied, false);
    assert.equal(run.userPrefix, undefined);
    assert.equal(run.messages.at(-1)?.content, task.userMessage);
  }

  await context.saveProfile(task.usage, { items: { [inputSource]: false } });
  const disabled = context.prepareRun({
    ...task,
    readInputSource: () => { throw new Error("The disabled source rule must not read its provider."); },
  });
  assert.equal(disabled.assembly.rules.find(rule => rule.id === inputSource)?.applied, false);
  assert.equal(disabled.userPrefix, undefined);
  assert.equal(disabled.messages.at(-1)?.content, task.userMessage);
});

test("message prefix renders mixed snapshot groups in actual position order with only business fields", () => {
  const temporary: UserMessagePrefixPart[] = [
    { ruleId: "rule.first", position: 0, data: { first: "A" } },
    { ruleId: "rule.last", position: 2, data: { last: "C" } },
  ];
  const permanent = [{ ruleId: "rule.middle", position: 1, data: { middle: "B" } }];
  assert.equal(formatUserMessage("原文", [...temporary, ...permanent]),
    '【系统注入】\n{"first":"A","middle":"B","last":"C"}\n\n【输入内容】\n原文');
  assert.equal(formatUserMessage("原文", permanent), '【系统注入】\n{"middle":"B"}\n\n【输入内容】\n原文');
  assert.equal(formatUserMessage(" 原文\n", []), " 原文\n");
});
