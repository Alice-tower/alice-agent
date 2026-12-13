import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { API_VERSION } from "../../src/api/contracts.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";
import { createBackendTimeTool } from "../../src/tools/index.ts";
import { chunk, fixture, sse } from "../provider/fixture.ts";
import { mockContext } from "./context-fixture.ts";
import { memoryModelConfiguration } from "./model-fixture.ts";

test("request records correlate real payloads and assembly decisions with the scope and model round", { timeout: 10_000 }, async t => {
  const upstream = await fixture(t, (incoming, response) => {
    if (incoming.path.endsWith("/models")) {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    const last = (incoming.body.messages as { role: string; content?: string }[]).at(-1);
    if (last?.role === "user" && last.content?.includes("查时钟")) {
      sse(response, [chunk({ tool_calls: [{ index: 0, id: "clock", type: "function", function: { name: "get_backend_time", arguments: "{}" } }] }, "tool_calls")]);
    } else if (last?.role === "user" && last.content?.includes("失败请求")) {
      response.writeHead(429).end();
    } else sse(response, [chunk({ content: "完成" }, "stop")]);
  });
  const { models } = await memoryModelConfiguration();
  const provider = await models.saveProvider({ name: "测试供应商", protocol: "openai-chat", baseUrl: upstream.baseUrl, apiKey: "fixture-api-key", maxTokensField: "both" });
  const policy = await models.savePolicy({ name: "测试策略", providerId: provider.id, model: "test-model", parameters: { maxOutputTokens: 64 } });
  await models.setUsage("chat", { primaryPolicyId: policy.id });
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const storage = openSqliteStorage(":memory:");
  const tool = { ...createBackendTimeTool(), execute: async () => "固定时钟" };
  const context = await mockContext(storage.contextCatalog, [tool]);
  await context.saveProfile("session-chat", { items: { "rule.history": false, "rule.message-time": 1 } });
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const token = randomUUID();
  const server = createBackendServer({ token, service, persistentChat, models, context });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new BackendClient({ baseUrl, token });
  t.after(async () => {
    await client.close();
    await Promise.all([service.stop(), persistentChat.stop()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    storage.close();
  });
  assert.equal((await client.connect()).status, "connected");
  const conversation = await client.createConversation();
  const other = await client.createConversation();
  const input = { requestId: randomUUID(), text: "查时钟" };
  const ordinary = await client.submit(conversation.id, input);
  await client.follow({ scope: "conversation", id: ordinary.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(service.run(ordinary.id).status, "completed");
  assert.equal((await client.submit(conversation.id, input)).id, ordinary.id);
  const persistent = await client.submitPersistentChat({ requestId: randomUUID(), text: "常驻消息" });
  await client.follow({ scope: "persistent-chat", id: persistent.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(persistentChat.run(persistent.id).status, "completed");
  assert.equal(ordinary.id, persistent.id);

  context.editCatalogItem("rule.message-time", { displayName: "修改后的名称" });
  await context.saveProfile("session-chat", { items: { "rule.history": true, "rule.message-time": 4 } });
  const groups = await client.requestRecords(conversation.id);
  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.ok(group && group.requests[0] && group.requests[1]);
  assert.equal(group.inputPreview, "查时钟");
  assert.equal(group.inputCreatedAt, ordinary.createdAt);
  assert.deepEqual(group.requests.map(record => [record.runId, record.turn]), [[ordinary.id, 1], [ordinary.id, 2]]);
  assert.ok(group.requests.every(record => !Object.hasOwn(record, "request")));

  const first = await client.requestRecord(conversation.id, group.requests[0].id);
  const second = await client.requestRecord(conversation.id, group.requests[1].id);
  const modelRequests = () => upstream.requests.filter(request => request.path.endsWith("/chat/completions"));
  assert.deepEqual(first.assembly.initial, second.assembly.initial);
  assert.equal(first.assembly.policy.id, policy.id);
  assert.deepEqual(first.assembly.initial.rules.find(rule => rule.id === "rule.message-time"), {
    id: "rule.message-time", kind: "user-prefix", displayName: "消息时间", value: 1, applied: true,
  });
  assert.equal(first.assembly.initial.historyMessages, 0);
  assert.deepEqual(first.assembly.initial.userPrefix, [{
    ruleId: "rule.message-time", lifetime: "temporary", data: { timestamp: new Date(ordinary.createdAt).toISOString() },
  }]);
  assert.deepEqual(first.assembly.round.messageRoles, ["system", "user"]);
  assert.deepEqual(second.assembly.round.messageRoles, ["system", "user", "assistant", "tool"]);
  assert.deepEqual(second.assembly.round.toolResults, [{ name: "get_backend_time", toolCallId: "clock" }]);
  assert.deepEqual([first.request, second.request], modelRequests().slice(0, 2).map(item => ({
    method: "POST", url: `${new URL(upstream.baseUrl).origin}${item.path}`, body: item.rawBody,
  })));
  assert.equal(modelRequests()[0]?.headers.authorization, "Bearer fixture-api-key");
  assert.doesNotMatch(JSON.stringify(second), /fixture-api-key|authorization/i);
  assert.deepEqual(await client.requestRecords(other.id), []);
  assert.deepEqual((await client.requestRecords("persistent-chat")).map(row => row.inputPreview), ["常驻消息"]);
  await assert.rejects(client.requestRecord(other.id, first.id), /请求记录已不可用/);
  await assert.rejects(client.requestRecord("persistent-chat", first.id), /请求记录已不可用/);
  const unauthenticated = await fetch(`${baseUrl}/api/v${API_VERSION}/conversations/${conversation.id}/request-records/${first.id}`);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body?.cancel();

  const rejected = await client.submit(conversation.id, { requestId: randomUUID(), text: "失败请求" });
  await client.follow({ scope: "conversation", id: rejected.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(service.run(rejected.id).status, "failed");
  const failedRequest = (await client.requestRecords(conversation.id))[0]?.requests[0];
  assert.ok(failedRequest);
  const savedFailure = await client.requestRecord(conversation.id, failedRequest.id);
  assert.equal(savedFailure.runId, rejected.id);
  assert.equal(savedFailure.request.body, modelRequests()[3]?.rawBody);
  assert.equal(savedFailure.assembly.initial.inputGap?.previousInputAt, ordinary.createdAt);
  assert.equal(savedFailure.assembly.initial.inputGap?.thresholdMs, 30 * 60_000);
  assert.equal(savedFailure.assembly.initial.historyMessages, 4);
  assert.deepEqual(savedFailure.assembly.initial.historyRuns, [{ runId: ordinary.id, inputPreview: "查时钟", messageCount: 4 }]);
});

test("SQLite upgrades v8 and retains the newest 200 model sends across chats", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/model-requests-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "alice.sqlite");
  const initial = openSqliteStorage(path);
  const conversation = initial.chat.createConversation();
  const fields = { providerId: randomUUID(), model: "test-model", status: "running" as const, turns: 0, content: [], createdAt: 1, updatedAt: 1 };
  const input = { requestId: randomUUID(), text: "普通消息" };
  const ordinary = initial.chat.startRun({ ...fields, requestId: input.requestId, conversationId: conversation.id }, input);
  const persistent = initial.persistentChat.startRun({ ...fields, requestId: randomUUID() }, "常驻消息");
  const completed = { status: "completed" as const, finishedAt: 2, updatedAt: 2 };
  initial.chat.finishRun({ ...ordinary, ...completed });
  initial.persistentChat.finishRun({ ...persistent, ...completed });
  initial.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE scheduled_task_runs; DROP TABLE scheduled_task_plans; DROP TABLE model_request_records; ALTER TABLE context_items DROP COLUMN content; PRAGMA user_version=8;");
  legacy.close();

  const storage = openSqliteStorage(path);
  try {
    const record = {
      turn: 1, createdAt: 20, model: fields.model,
      assembly: {
        initial: { rules: [], historyMessages: 0, historyRuns: [], userPrefix: [] },
        policy: { id: randomUUID(), name: "测试策略", providerId: fields.providerId, providerName: "测试供应商", model: fields.model, parameters: {} },
        round: { messageRoles: ["user" as const], tools: [], toolResults: [] },
      },
      request: { method: "POST", url: "http://127.0.0.1/v1/chat/completions", body: '{"model":"test-model"}' },
    };
    assert.deepEqual(storage.chat.requestRecords(conversation.id), []);
    storage.chat.saveModelRequest(ordinary, record);
    const oldest = storage.chat.requestRecords(conversation.id)[0]?.requests[0];
    assert.ok(oldest);
    for (let index = 0; index < 200; index++) {
      storage.persistentChat.saveModelRequest(persistent, { ...record, createdAt: 10 });
    }
    assert.deepEqual(storage.chat.requestRecords(conversation.id), []);
    assert.equal(storage.chat.requestRecord(conversation.id, oldest.id), undefined);
    assert.equal(storage.persistentChat.requestRecords()[0]?.requests.length, 200);
    assert.deepEqual(storage.chat.history(conversation.id), [{ role: "user", content: "普通消息" }]);
  } finally { storage.close(); }

  const reopened = openSqliteStorage(path);
  try {
    const retained = reopened.persistentChat.requestRecords()[0]?.requests;
    assert.equal(retained?.length, 200);
    const last = retained?.at(-1);
    assert.ok(last);
    assert.equal(reopened.persistentChat.requestRecord(last.id)?.request.body, '{"model":"test-model"}');
  } finally { reopened.close(); }
});
