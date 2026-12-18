import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { API_VERSION, isRunActive, type RunUsage } from "../../src/api/contracts.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";
import { createBackendTimeTool, textToolResult } from "../../src/tools/index.ts";
import { chunk, fixture, sse } from "../provider/fixture.ts";
import { mockContext } from "./context-fixture.ts";
import { memoryModelConfiguration } from "./model-fixture.ts";
import { databasePath, restoreLegacyModelRequests } from "./sqlite-fixture.ts";

const missingCounts = { inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, reasoningTokens: null };

test("request records correlate real payloads and assembly decisions with the scope and model round", { timeout: 10_000 }, async t => {
  const upstream = await fixture(t, (incoming, response) => {
    if (incoming.path.endsWith("/models")) {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    const last = (incoming.body.messages as { role: string; content?: string }[]).at(-1);
    if (last?.role === "user" && last.content?.includes("查时钟")) {
      sse(response, [
        chunk({ tool_calls: [{ index: 0, id: "clock", type: "function", function: { name: "get_backend_time", arguments: "{}" } }] }, "tool_calls"),
        { choices: [], usage: { prompt_tokens: 800, completion_tokens: 50, total_tokens: 850, prompt_cache_hit_tokens: 400 } },
      ]);
    } else if (last?.role === "tool") {
      sse(response, [{ ...chunk({ content: "完成" }, "stop"), usage: {
        prompt_tokens: 1200, completion_tokens: 100, total_tokens: 1300, prompt_cache_hit_tokens: 0,
        completion_tokens_details: { reasoning_tokens: 30 },
      } }]);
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
  const tool = { ...createBackendTimeTool(), execute: async () => textToolResult("固定时钟") };
  const context = await mockContext(storage.contextCatalog, [tool]);
  await context.saveProfile("session-chat", { history: { enabled: false, userImages: 3, toolImages: 1 }, items: { "rule.message-time": 1 } });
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
  assert.equal(await client.latestRequestUsage(conversation.id), null);
  assert.equal(await client.latestRequestUsage("persistent-chat"), null);
  await assert.rejects(client.latestRequestUsage(randomUUID()), /内容已不存在/);
  const input = { requestId: randomUUID(), text: "查时钟" };
  const ordinary = await client.submit(conversation.id, input);
  let liveUsage: RunUsage | undefined;
  await client.follow({ scope: "conversation", id: ordinary.id }, AbortSignal.timeout(3000), run => {
    if (isRunActive(run.status)) assert.equal(run.usage, undefined);
    else liveUsage = run.usage;
  });
  const expectedUsage = {
    requestCount: 2, inputTokens: 2000, outputTokens: 150, totalTokens: 2150,
    cachedInputTokens: 400, reasoningTokens: 30, partial: ["reasoningTokens"],
  };
  assert.deepEqual(liveUsage, expectedUsage);
  assert.deepEqual((await client.conversation(conversation.id)).runs[0]?.usage, expectedUsage);
  assert.equal(service.run(ordinary.id).status, "completed");
  const repeated = await client.submit(conversation.id, input);
  assert.equal(repeated.id, ordinary.id);
  assert.deepEqual(repeated.usage, expectedUsage);
  const persistent = await client.submitPersistentChat({ requestId: randomUUID(), text: "常驻消息" });
  await client.follow({ scope: "persistent-chat", id: persistent.id }, AbortSignal.timeout(3000), () => {});
  assert.equal(persistentChat.run(persistent.id).status, "completed");
  assert.equal(ordinary.id, persistent.id);
  assert.deepEqual((await client.persistentChat()).entries[0]?.run.usage, { ...missingCounts, requestCount: 1, partial: [] });
  const lastUsage = { inputTokens: 1200, outputTokens: 100, totalTokens: 1300, cachedInputTokens: 0, reasoningTokens: 30 };
  assert.deepEqual(await client.latestRequestUsage(conversation.id), lastUsage);
  assert.deepEqual(await client.latestRequestUsage("persistent-chat"), missingCounts);
  assert.equal(await client.latestRequestUsage(other.id), null);

  context.editCatalogItem("rule.message-time", { displayName: "修改后的名称" });
  await context.saveProfile("session-chat", { history: { enabled: true, userImages: 3, toolImages: 1 }, items: { "rule.message-time": 4 } });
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
  assert.deepEqual(group.requests.map(r => [r.status, r.inputTokens, r.outputTokens, r.totalTokens, r.cachedInputTokens, r.reasoningTokens]), [
    ["completed", 800, 50, 850, 400, null], ["completed", 1200, 100, 1300, 0, 30],
  ]);
  for (const [index, detail] of [first, second].entries()) {
    assert.equal(typeof detail.finishedAt, "number");
    assert.deepEqual(detail, { ...group.requests[index], assembly: detail.assembly, request: detail.request });
  }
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
  assert.equal(savedFailure.status, "failed");
  assert.deepEqual(await client.latestRequestUsage(conversation.id), lastUsage);
  assert.deepEqual(service.run(rejected.id).usage, { ...missingCounts, requestCount: 1, partial: [] });
  assert.equal(savedFailure.runId, rejected.id);
  assert.equal(savedFailure.request.body, modelRequests()[3]?.rawBody);
  assert.equal(savedFailure.assembly.initial.inputGap?.previousInputAt, ordinary.createdAt);
  assert.equal(savedFailure.assembly.initial.inputGap?.thresholdMs, 30 * 60_000);
  assert.equal(savedFailure.assembly.initial.historyMessages, 4);
  assert.deepEqual(savedFailure.assembly.initial.historyRuns, [{ runId: ordinary.id, inputPreview: "查时钟", messageCount: 4 }]);
});

test("each model send stores its own reported counters and terminal status", { timeout: 10_000 }, async t => {
  const path = await databasePath(t);
  const pending = Promise.withResolvers<void>();
  const shutdown = Promise.withResolvers<void>();
  let sends = 0;
  const upstream = await fixture(t, (incoming, response) => {
    if (incoming.path.endsWith("/models")) {
      response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    switch (++sends) {
      case 1:
        return sse(response, [
          chunk({ tool_calls: [{ index: 0, id: "clock", type: "function", function: { name: "get_backend_time", arguments: "{}" } }] }, "tool_calls"),
          { choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26,
            prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 3 } } },
        ]);
      case 2:
        return sse(response, [
          { ...chunk({ content: "回复" }), usage: { prompt_tokens: 32, completion_tokens: 1 } },
          { ...chunk({ content: "结束" }, "stop"), usage: { prompt_tokens: 32, completion_tokens: 2, prompt_cache_hit_tokens: 0 } },
        ]);
      case 3: return sse(response, [chunk({ content: "没有统计" }, "stop")]);
      case 4: return sse(response, [{ ...chunk({ content: "截断" }, "length"), usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }]);
      case 5: return sse(response, [{ ...chunk({ content: "中断" }), usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }]);
      case 6: return pending.resolve();
      case 7: return shutdown.resolve();
      default: response.writeHead(429).end();
    }
  });
  const { models } = await memoryModelConfiguration();
  const provider = await models.saveProvider({ name: "测试", protocol: "openai-chat", baseUrl: upstream.baseUrl, maxTokensField: "both" });
  const policy = await models.savePolicy({ name: "测试", providerId: provider.id, model: "test-model", parameters: {} });
  await models.setUsage("chat", { primaryPolicyId: policy.id });
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const storage = openSqliteStorage(path);
  const context = await mockContext(storage.contextCatalog, [{ ...createBackendTimeTool(), execute: async () => textToolResult("12:00") }]);
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistent = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const { id } = service.createConversation();
  const input = () => ({ requestId: randomUUID(), text: "测试" });
  const signal = AbortSignal.timeout(5000);
  async function waitForRun(chat: RunService | PersistentChatService, runId: string) {
    let run = chat.run(runId);
    while (isRunActive(run.status) && !signal.aborted) run = await chat.waitForUpdate(runId, run.updatedAt, signal);
    return run.status;
  }
  try {
    const first = input();
    const run = service.submit(id, first);
    assert.equal(await waitForRun(service, run.id), "completed");
    assert.deepEqual(service.latestRequestUsage(id), { ...missingCounts, inputTokens: 32, outputTokens: 2, cachedInputTokens: 0 });
    assert.deepEqual(service.run(run.id).usage, {
      requestCount: 2, inputTokens: 52, outputTokens: 8, totalTokens: 26, cachedInputTokens: 8, reasoningTokens: 3,
      partial: ["totalTokens", "reasoningTokens"],
    });
    assert.equal(service.submit(id, first).id, run.id);
    assert.equal(await waitForRun(persistent, persistent.submit(input()).id), "completed");
    assert.equal(await waitForRun(service, service.submit(id, input()).id), "limited");
    const limited = { ...missingCounts, inputTokens: 3, outputTokens: 4, totalTokens: 7 };
    assert.deepEqual(service.latestRequestUsage(id), limited);
    assert.equal(await waitForRun(service, service.submit(id, input()).id), "failed");
    const cancelled = service.submit(id, input());
    await pending.promise;
    assert.deepEqual(service.latestRequestUsage(id), limited);
    assert.equal(service.requestRecords(id)[0]?.requests[0]?.status, "running");
    assert.equal(service.run(cancelled.id).usage, undefined);
    service.cancel(cancelled.id);
    assert.equal(await waitForRun(service, cancelled.id), "cancelled");
    assert.deepEqual(service.latestRequestUsage(id), limited);
    assert.equal(service.requestRecords(id)[0]?.requests[0]?.status, "cancelled");
    assert.equal(service.conversation(id).runs.find(run => run.status === "failed")?.usage?.totalTokens, 3);
    persistent.submit(input());
    await shutdown.promise;
  } finally {
    await Promise.all([service.stop(), persistent.stop()]);
    storage.close();
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM model_request_records ORDER BY id").all();
    assert.ok(rows.every(row => row.provider_id === provider.id && row.policy_id === policy.id && typeof row.finished_at === "number"));
    assert.ok(rows.every(row => !("assembly_json" in row) && !("request_json" in row)));
    assert.deepEqual(rows.map(row => [row.scope, row.turn, row.status, row.input_tokens, row.output_tokens,
      row.total_tokens, row.cached_input_tokens, row.reasoning_tokens]), [
      [id, 1, "completed", 20, 6, 26, 8, 3],
      [id, 2, "completed", 32, 2, null, 0, null],
      ["persistent-chat", 1, "completed", null, null, null, null, null],
      [id, 1, "limited", 3, 4, 7, null, null],
      [id, 1, "failed", 2, 1, 3, null, null],
      [id, 1, "cancelled", null, null, null, null, null],
      ["persistent-chat", 1, "interrupted", null, null, null, null, null],
    ]);
  } finally { db.close(); }
});

function requestRecord(providerId: string, model: string) {
  return {
    turn: 1, createdAt: 20, model,
    assembly: {
      initial: {
        rules: [{ id: "rule.history", kind: "conversation-history" as const, displayName: "原会话历史", value: true, applied: false }],
        historyMessages: 0, historyRuns: [], userPrefix: [],
      },
      policy: { id: randomUUID(), name: "测试策略", providerId, providerName: "测试供应商", model, parameters: {} },
      round: { messageRoles: ["user" as const], tools: [], toolResults: [] },
    },
    request: { method: "POST", url: "http://127.0.0.1/v1/chat/completions", body: '{"model":"test-model"}' },
  };
}

test("unsafe token counts and sums do not block task history or request details", () => {
  const storage = openSqliteStorage(":memory:");
  try {
    const chat = storage.persistentChat;
    const record = requestRecord(randomUUID(), "test-model");
    const run = chat.startRun({
      requestId: randomUUID(), providerId: record.assembly.policy.providerId, model: record.model,
      status: "running", turns: 0, content: [], createdAt: 1, updatedAt: 1,
    }, "测试用量");
    for (const inputTokens of [Number.MAX_SAFE_INTEGER, 2]) {
      const finish = chat.saveModelRequest(run, record);
      finish({ status: "completed", finishedAt: 21, usage: {
        inputTokens, outputTokens: 1, cachedInputTokens: 0, totalTokens: inputTokens + 1,
      } });
    }
    const result = chat.finishRun({ ...run, status: "completed", finishedAt: 30, updatedAt: 30 });
    assert.deepEqual(result.usage, { ...missingCounts, requestCount: 2, outputTokens: 2, cachedInputTokens: 0, partial: [] });
    assert.deepEqual(chat.entries()[0]?.run.usage, result.usage);
    assert.deepEqual(chat.latestRequestUsage(), { ...missingCounts, inputTokens: 2, outputTokens: 1, totalTokens: 3, cachedInputTokens: 0 });
    const requests = chat.requestRecords()[0]?.requests;
    assert.deepEqual(requests?.map(r => [r.inputTokens, r.totalTokens]), [[Number.MAX_SAFE_INTEGER, null], [2, 3]]);
    const first = requests?.[0];
    assert.ok(first);
    assert.deepEqual(chat.requestRecord(first.id), { ...first, ...record });
  } finally { storage.close(); }
});

test("v12 migration keeps request IDs, payloads and policy references without inventing outcomes or usage", async t => {
  const path = await databasePath(t);
  const initial = openSqliteStorage(path);
  const record = requestRecord(randomUUID(), "test-model");
  const { policy } = record.assembly;
  const run = initial.persistentChat.startRun({
    requestId: randomUUID(), providerId: policy.providerId, model: record.model, status: "running",
    turns: 0, content: [], createdAt: 1, updatedAt: 1,
  }, "旧对话");
  initial.persistentChat.finishRun({ ...run, status: "completed", finishedAt: 30, updatedAt: 30 });
  initial.close();
  const legacy = new DatabaseSync(path);
  try {
    restoreLegacyModelRequests(legacy);
    legacy.prepare("INSERT INTO model_request_records VALUES (57, 'persistent-chat', ?, 1, 20, ?, ?, ?)")
      .run(Number(run.id), record.model, JSON.stringify(record.assembly), JSON.stringify(record.request));
    legacy.exec("PRAGMA user_version=12");
  } finally { legacy.close(); }

  const upgraded = openSqliteStorage(path);
  try {
    assert.deepEqual(upgraded.persistentChat.requestRecord("57"), {
      id: "57", runId: run.id, ...record, ...missingCounts, status: "unknown", finishedAt: null,
    });
    assert.equal(upgraded.persistentChat.requestRecords()[0]?.inputPreview, "旧对话");
    assert.deepEqual(upgraded.persistentChat.latestRequestUsage(), missingCounts);
    const finish = upgraded.persistentChat.saveModelRequest(run, record);
    finish({ status: "completed", finishedAt: 50, usage: { totalTokens: 42 } });
    assert.deepEqual(upgraded.persistentChat.run(run.id)?.usage, {
      ...missingCounts, requestCount: 2, totalTokens: 42, partial: ["totalTokens"],
    });
  } finally { upgraded.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 15);
    assert.deepEqual(db.prepare(`
      SELECT id, provider_id, policy_id, status, finished_at, total_tokens FROM model_request_records ORDER BY id
    `).all().map(row => Object.values(row)), [
      [57, policy.providerId, policy.id, "unknown", null, null],
      [58, policy.providerId, policy.id, "completed", 50, 42],
    ]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});

test("SQLite upgrades v8 and retains all sends but only the newest 200 details across chats", async t => {
  const path = await databasePath(t);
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
  legacy.exec("DROP TABLE scheduled_task_runs; DROP TABLE scheduled_task_plans; DROP TABLE model_request_details; DROP TABLE model_request_records; ALTER TABLE context_items DROP COLUMN content; PRAGMA user_version=8;");
  legacy.close();

  const storage = openSqliteStorage(path);
  try {
    const record = requestRecord(fields.providerId, fields.model);
    assert.deepEqual(storage.chat.requestRecords(conversation.id), []);
    const finishOldest = storage.chat.saveModelRequest(ordinary, record);
    const oldest = storage.chat.requestRecords(conversation.id)[0]?.requests[0];
    assert.ok(oldest);
    for (let index = 0; index < 200; index++) {
      const finish = storage.persistentChat.saveModelRequest(persistent, { ...record, createdAt: 10 });
      if (index < 199) finish({ status: "completed", finishedAt: 11, usage: { totalTokens: index } });
    }
    assert.deepEqual(storage.chat.requestRecords(conversation.id), []);
    assert.equal(storage.chat.requestRecord(conversation.id, oldest.id), undefined);
    assert.equal(storage.persistentChat.requestRecords()[0]?.requests.length, 200);
    assert.deepEqual(storage.persistentChat.latestRequestUsage(), { ...missingCounts, totalTokens: 198 });
    finishOldest({ status: "completed", finishedAt: 30, usage: { totalTokens: 999 } });
    finishOldest({ status: "failed", finishedAt: 40 });
    assert.deepEqual(storage.chat.history(conversation.id), [{ role: "user", content: "普通消息" }]);
  } finally { storage.close(); }

  const reopened = openSqliteStorage(path);
  try {
    assert.deepEqual(reopened.chat.latestRequestUsage(conversation.id), { ...missingCounts, totalTokens: 999 });
    assert.deepEqual(reopened.persistentChat.latestRequestUsage(), { ...missingCounts, totalTokens: 198 });
    assert.deepEqual(reopened.chat.conversation(conversation.id)?.runs[0]?.usage, {
      ...missingCounts, requestCount: 1, totalTokens: 999, partial: [],
    });
    assert.deepEqual(reopened.persistentChat.entries()[0]?.run.usage, {
      ...missingCounts, requestCount: 200, totalTokens: 199 * 198 / 2, partial: ["totalTokens"],
    });
    const retained = reopened.persistentChat.requestRecords()[0]?.requests;
    assert.equal(retained?.length, 200);
    const last = retained?.at(-1);
    assert.ok(last);
    assert.equal(reopened.persistentChat.requestRecord(last.id)?.request.body, '{"model":"test-model"}');
  } finally { reopened.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM model_request_records").get()?.n, 201);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM model_request_details").get()?.n, 200);
    assert.deepEqual(db.prepare(`
      SELECT id, status, finished_at, total_tokens FROM model_request_records WHERE id IN (1, 2, 200, 201) ORDER BY id
    `).all().map(row => Object.values(row)), [
      [1, "completed", 30, 999], [2, "completed", 11, 0], [200, "completed", 11, 198], [201, "interrupted", null, null],
    ]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db.close(); }
});
