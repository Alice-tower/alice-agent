import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { API_VERSION, CLIENT_SESSION_HEADER, ContextCatalogItemSchema, isRunActive, type ExecutionSnapshot } from "../../src/api/contracts.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { ContextService, formatUserMessage, type StoredContextProfile, type UserMessagePrefixPart } from "../../src/context/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { ProviderRegistry, type CompletionRequest } from "../../src/provider/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { FileContextProfileStore, openSqliteStorage } from "../../src/storage/index.ts";
import { registerBackendTimeTool } from "../../src/tools/index.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

const retiredTimeRule = "rule.current-time";
const timeTool = "tool.backend-time";
const systemRule = "rule.system-prompt";
const historyRule = "rule.history";
const toolInstructions = "rule.tool-instructions";
const messageTime = "rule.message-time";
const defaults = { [systemRule]: true, [historyRule]: true, [toolInstructions]: true, [messageTime]: 0, [timeTool]: true };
const disabled = { items: { [systemRule]: false, [historyRule]: false, [toolInstructions]: false, [messageTime]: 0, [timeTool]: false } };
const replay = { items: { ...disabled.items, [systemRule]: true, [historyRule]: true } };

function withTimestamp(text: string, createdAt: number): string {
  return `【系统注入】\n{"timestamp":"${new Date(createdAt).toISOString()}"}\n\n【主人的话】\n${text}`;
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
  const context = new ContextService({ catalog: storage.contextCatalog, profiles: new FileContextProfileStore(profilePath), tools: [registerBackendTimeTool()] });
  await context.initialize();
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const token = "context-test-access-token-123";
  const server = createBackendServer({ token, service, persistentChat, models, context });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new BackendClient({ baseUrl, token });
  t.after(async () => {
    resume.resolve();
    await client.close();
    await Promise.all([service.stop(), persistentChat.stop()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const connected = await client.connect();
  assert.equal(connected.status, "connected");
  const request = (path: string, data?: unknown) => fetch(`${baseUrl}/api/v${API_VERSION}/context/${path}`, {
    method: data === undefined ? "GET" : "PUT",
    headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: connected.credential, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const catalog = await request("catalog");
  assert.equal(catalog.status, 200);
  const items = ContextCatalogItemSchema.array().parse(await catalog.json());
  assert.deepEqual(items.map(item => [item.kind, item.id, item.configType]), [
    ["system-prompt", systemRule, "boolean"], ["system-prompt", toolInstructions, "boolean"],
    ["conversation-history", historyRule, "boolean"], ["user-prefix", messageTime, "integer"], ["tool", timeTool, "boolean"],
  ]);
  assert.equal(items.find(item => item.id === historyRule)?.fixedPosition, "after-system");
  assert.ok(items.every(item => item.description));
  assert.deepEqual(await (await request("profiles/session-chat")).json(), { usage: "session-chat", items: defaults });
  for (const invalid of [
    { items: { [timeTool]: 1 } },
    { items: { [messageTime]: true } },
    { items: { [messageTime]: 5 } },
    { items: { [retiredTimeRule]: true } },
    { items: { "tool.missing": true } },
  ]) {
    assert.equal((await request("profiles/session-chat", invalid)).status, 400);
  }
  assert.equal((await request("catalog/tool.missing", { displayName: "不存在", sortOrder: 0 })).status, 404);
  assert.equal((await request(`catalog/${historyRule}`, { displayName: "会话记录", sortOrder: -100 })).status, 400);
  const renamedHistory = await request(`catalog/${historyRule}`, { displayName: "会话记录" });
  assert.equal(renamedHistory.status, 200);
  assert.equal(ContextCatalogItemSchema.parse(await renamedHistory.json()).displayName, "会话记录");
  assert.equal((await request(`catalog/${timeTool}`, { displayName: "后台时钟", sortOrder: -30 })).status, 200);
  const reordered = ContextCatalogItemSchema.array().parse(await (await request("catalog")).json());
  assert.deepEqual(reordered.map(item => item.id), [systemRule, toolInstructions, historyRule, messageTime, timeTool]);
  assert.equal((await request(`catalog/${toolInstructions}`, { displayName: "工具使用说明", sortOrder: -50 })).status, 200);
  assert.deepEqual(context.catalog().map(item => item.id), [toolInstructions, systemRule, historyRule, messageTime, timeTool]);
  assert.equal((await request("profiles/session-chat", { items: { ...defaults, [historyRule]: false, [messageTime]: 1 } })).status, 200);
  const conversation = await client.createConversation();
  const first = await client.submit(conversation.id, { requestId: randomUUID(), text: "查时间" });
  await reached.promise;
  const saves = await Promise.all([
    request("profiles/session-chat", disabled), request("profiles/persistent-chat", { items: { ...replay.items, [messageTime]: 2 } }),
  ]);
  assert.deepEqual(saves.map(response => response.status), [200, 200]);
  resume.resolve();
  await client.follow({ scope: "conversation", id: first.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(service.run(first.id).status, "completed");
  assert.equal(service.run(first.id).turns, 2);
  assert.equal(requests[1]?.messages.at(-1)?.role, "tool");
  assert.match(String(requests[0]?.messages[0]?.content), /get_backend_time[\s\S]*私人助理/);
  assert.deepEqual(requests[1]?.messages[0], requests[0]?.messages[0]);
  for (const round of requests.slice(0, 2)) {
    assert.deepEqual(round.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("查时间", first.createdAt)]);
  }
  assert.ok(!storage.chat.history(conversation.id).some(message => message.role === "system"));
  const second = await client.submit(conversation.id, { requestId: randomUUID(), text: "接着说" });
  await client.follow({ scope: "conversation", id: second.id }, AbortSignal.timeout(3000), () => {});
  const third = await client.submitPersistentChat({ requestId: randomUUID(), text: "常驻会话" });
  await client.follow({ scope: "persistent-chat", id: third.id }, AbortSignal.timeout(3000), () => {});
  assert.equal((await request("profiles/persistent-chat", replay)).status, 200);
  const fourth = await client.submitPersistentChat({ requestId: randomUUID(), text: "继续常驻会话" });
  await client.follow({ scope: "persistent-chat", id: fourth.id }, AbortSignal.timeout(3000), () => {});
  assert.deepEqual(requests.map(request => (request.tools ?? []).map(tool => tool.name)), [["get_backend_time"], ["get_backend_time"], [], [], []]);
  assert.match(String(requests[3]?.messages[0]?.content), /常驻对话/);
  assert.deepEqual(requests[2]?.messages, [{ role: "user", content: "接着说" }]);
  assert.deepEqual(storage.chat.history(conversation.id).filter(message => message.role === "user").map(message => message.content), ["查时间", "接着说"]);
  assert.deepEqual(requests[3]?.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("常驻会话", third.createdAt)]);
  assert.deepEqual(requests[4]?.messages.filter(message => message.role === "user").map(message => message.content), [withTimestamp("常驻会话", third.createdAt), "继续常驻会话"]);
  assert.deepEqual((await client.persistentChat()).entries.map(entry => entry.text), ["常驻会话", "继续常驻会话"]);

  const restored = new ContextService({ catalog: storage.contextCatalog, profiles: new FileContextProfileStore(profilePath), tools: [registerBackendTimeTool()] });
  await restored.initialize();
  assert.deepEqual(restored.profile("session-chat"), { usage: "session-chat", ...disabled });
  assert.deepEqual(restored.profile("persistent-chat"), { usage: "persistent-chat", ...replay });
  const restoredTool = restored.catalog().find(item => item.id === timeTool);
  assert.ok(restoredTool);
  assert.equal(restoredTool.displayName, "后台时钟");
  assert.equal(restoredTool.sortOrder, -30);
  assert.match(restoredTool.description ?? "", /get_backend_time/);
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
    return "工具原文";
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
  await context.saveProfile("session-chat", { items: { [historyRule]: false, [messageTime]: 3 } });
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
  const temporary = await complete(service.submit(conversation.id, input), service);
  assert.deepEqual(userInputs(), [withTimestamp(input.text, temporary.createdAt)]);
  assert.deepEqual(storage.chat.history(conversation.id).filter(message => message.role === "user").map(message => message.content), ["查时间", input.text]);

  now += halfHour - 1;
  assert.deepEqual(service.submit(conversation.id, input), temporary);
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
  await complete(persistentChat.submit({ requestId: randomUUID(), text: "永久前置" }), persistentChat);
  assert.deepEqual(userInputs(), ["常驻首条", permanent]);

  await Promise.all([service.stop(), persistentChat.stop()]);
  storage.close();
  storage = openSqliteStorage(path);
  const restoredContext = new ContextService({ catalog: storage.contextCatalog, profiles, tools });
  await restoredContext.initialize();
  assert.equal(restoredContext.profile("session-chat").items[messageTime], 3);
  assert.equal(restoredContext.profile("persistent-chat").items[messageTime], 4);
  restored = new PersistentChatService({ store: storage.persistentChat, models, runtime, context: restoredContext });
  now += 60_000;
  await complete(restored.submit({ requestId: randomUUID(), text: "常驻续接" }), restored);
  assert.deepEqual(userInputs(), ["常驻首条", permanent, "常驻续接"]);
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
  const retiredItem = { id: retiredTimeRule, kind: "system-prompt", configType: "boolean", displayName: "旧时间规则", sortOrder: 8 } as const;
  storage.contextCatalog.initialize([retiredItem]);
  const options = { profiles, tools: [registerBackendTimeTool()], catalog: storage.contextCatalog };
  const context = new ContextService(options);
  await context.initialize();
  assert.deepEqual(context.profile("session-chat"), { usage: "session-chat", items: { ...defaults, [timeTool]: false } });
  assert.deepEqual(context.profile("persistent-chat"), { usage: "persistent-chat", items: { ...disabled.items, [timeTool]: true } });
  assert.ok(!context.catalog().some(item => item.id === retiredTimeRule));
  assert.ok((await profiles.load())?.every(profile => profile.version === 2 && profile.items[retiredTimeRule] === true));
  assert.deepEqual(storage.contextCatalog.initialize([]).find(item => item.id === retiredTimeRule), retiredItem);

  const readPreviousInputAt = () => { throw new Error("Gap mode was disabled"); };
  const session = context.prepareRun({
    usage: "session-chat", userMessage: "继续", createdAt: 1, readPreviousInputAt,
    readHistory: () => ({ messages: [{ role: "user", content: "先前" }], runs: [] }),
  });
  assert.deepEqual(session.messages.map(message => message.role), ["system", "user", "user"]);
  assert.deepEqual(session.messages.slice(1).map(message => message.content), ["先前", "继续"]);
  assert.match(String(session.messages[0]?.content), /私人助理/);
  assert.doesNotMatch(String(session.messages[0]?.content), /工具操作|当前时间/);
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
    catalog: { initialize: items => [...items], update: () => {} },
    profiles: {
      load: async () => profiles,
      save: async next => {
        if (fail) throw new Error("File write failed");
        profiles = structuredClone(next.map(profile => ({ ...profile, version: 2 })));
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

test("message prefix renders mixed snapshot groups in actual position order with only business fields", () => {
  const temporary: UserMessagePrefixPart[] = [
    { ruleId: "rule.first", position: 0, data: { first: "A" } },
    { ruleId: "rule.last", position: 2, data: { last: "C" } },
  ];
  const permanent = [{ ruleId: "rule.middle", position: 1, data: { middle: "B" } }];
  assert.equal(formatUserMessage("原文", [...temporary, ...permanent]),
    '【系统注入】\n{"first":"A","middle":"B","last":"C"}\n\n【主人的话】\n原文');
  assert.equal(formatUserMessage("原文", permanent), '【系统注入】\n{"middle":"B"}\n\n【主人的话】\n原文');
  assert.equal(formatUserMessage(" 原文\n", []), " 原文\n");
});
