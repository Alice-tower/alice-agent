import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isRunActive, type ExecutionSnapshot, type RunSnapshot } from "../../src/api/contracts.ts";
import { createPiRuntime, type AgentRuntime, type RuntimeEvent } from "../../src/runtime/index.ts";
import { createBackendTimeTool, textToolResult } from "../../src/tools/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";
import { ProviderRegistry, type AssistantMessage, type LlmProvider } from "../../src/provider/index.ts";
import { mockContext } from "./context-fixture.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

async function mockModels(provider?: LlmProvider) {
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => provider ? { ...provider, id: config.id } : ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "Test model" }],
    complete: async () => { throw new Error("Fake runtime does not call model"); },
    stream: async function* () { throw new Error("Fake runtime does not call model"); },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  await configureChat(models);
  return models;
}

function* registerTool(turn: number, toolCallId: string, name: string, signal = new AbortController().signal): Generator<RuntimeEvent, number> {
  let registeredAt: number | undefined;
  yield { type: "tool-register", turn, toolCallId, name, signal, acknowledge: timestamp => { registeredAt = timestamp; } };
  assert.ok(registeredAt !== undefined);
  return registeredAt;
}

test("model messages publish atomically before task completion and survive multiple tools and SQLite reload", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/run-content-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "chat.sqlite");
  const models = await mockModels();
  const storage = openSqliteStorage(path);
  const store = storage.chat;
  let closed = false;
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const partial = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const origin = { providerId: "mock", model: "test-model" };
  const firstMessage: AssistantMessage = { role: "assistant", origin, content: [
    { type: "reasoning", text: "先查询时间", signature: "reasoning-signature" },
    { type: "text", text: "正在查询时间。", signature: "text-signature" },
    { type: "tool-call", id: "first", name: "clock", arguments: {} },
    { type: "tool-call", id: "second", name: "clock", arguments: {} },
  ] };
  // The final message includes blocks that weren't streamed, interleaved within one turn.
  const finalMessage: AssistantMessage = { role: "assistant", origin, content: [
    { type: "reasoning", text: "核对结果" }, { type: "text", text: "现在是中午。" },
    { type: "reasoning", text: "计算剩余时间" }, { type: "text", text: "还有十二小时。" },
  ] };
  const runtime: AgentRuntime = { async *run(request, { signal }) {
    yield { type: "message-start", turn: 1, createdAt: Date.now() };
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "先查询" };
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "时间" };
    yield { type: "text-delta", turn: 1, index: 1, text: "正在查询" };
    partial.resolve();
    await publish.promise;
    yield { type: "assistant-message", turn: 1, message: firstMessage };
    const firstRegisteredAt = yield* registerTool(1, "first", "clock", signal);
    yield { type: "tool-start", turn: 1, toolCallId: "first", name: "clock", arguments: {}, registeredAt: firstRegisteredAt, startedAt: Date.now() };
    reached.resolve();
    await gate.promise;
    yield { type: "tool-end", turn: 1, toolCallId: "first", name: "clock", ...textToolResult("12:00"), isError: false };
    const secondRegisteredAt = yield* registerTool(1, "second", "clock", signal);
    yield { type: "tool-start", turn: 1, toolCallId: "second", name: "clock", arguments: {}, registeredAt: secondRegisteredAt, startedAt: Date.now() };
    yield { type: "tool-end", turn: 1, toolCallId: "second", name: "clock", ...textToolResult("12:01"), isError: false };
    yield { type: "assistant-message", turn: 2, message: finalMessage };
    yield { type: "done", result: { status: "completed", turns: 2, messages: [...request.messages, finalMessage] } };
  } };
  const service = new RunService({ store, models, runtime, context: await mockContext(storage.contextCatalog) });
  t.after(async () => { publish.resolve(); gate.resolve(); await service.stop(); if (!closed) storage.close(); });
  const conversation = service.createConversation();
  const input = { requestId: randomUUID(), text: "查询时间" };
  const submitted = service.submit(conversation.id, input);
  const snapshots: RunSnapshot[] = [];
  service.subscribe(submitted.id, run => snapshots.push(run));
  await partial.promise;
  for (const snapshot of [service.run(submitted.id), service.conversation(conversation.id).runs[0]!, service.submit(conversation.id, input)]) {
    assert.deepEqual(snapshot.content, []);
    assert.equal(Object.hasOwn(snapshot, "pendingContent"), false);
    assert.deepEqual(snapshot.activity, { type: "thinking", turn: 1 });
  }
  assert.ok(snapshots.every(snapshot => snapshot.content.length === 0));
  assert.deepEqual(store.run(submitted.id)?.pendingContent?.parts.map(part => part.text), ["先查询时间", "正在查询"]);
  const revision = service.run(submitted.id).updatedAt;
  publish.resolve();
  await reached.promise;
  assert.ok(service.run(submitted.id).updatedAt > revision);
  const active = service.run(submitted.id);
  assert.deepEqual(active.content.slice(0, 2), [
    { type: "reasoning", turn: 1, index: 0, text: "先查询时间" },
    { type: "text", turn: 1, index: 1, text: "正在查询时间。" },
  ]);
  assert.equal(active.content.length, 3);
  const activeTool = active.content[2];
  assert.ok(activeTool?.type === "tool");
  assert.equal(activeTool.callId, "first");
  assert.equal(activeTool.status, "running");
  const done = Promise.withResolvers<RunSnapshot>();
  const unsubscribe = service.subscribe(submitted.id, run => { if (!isRunActive(run.status)) done.resolve(run); });
  gate.resolve();
  const completed = await done.promise;
  unsubscribe();
  assert.equal(completed.status, "completed");
  assert.ok(snapshots.some(run => run.status === "running" && run.content.length === 2));
  assert.ok(snapshots.every(run => run.content.every(part => part.type !== "text" || part.text !== "正在查询")));
  assert.ok(snapshots.every(run => !Object.hasOwn(run, "pendingContent")));
  const completedTools = completed.content.filter(part => part.type === "tool");
  assert.deepEqual(completedTools.map(tool => [tool.callId, tool.status, tool.output]), [
    ["first", "completed", "12:00"], ["second", "completed", "12:01"],
  ]);
  for (const tool of completedTools) {
    assert.ok(tool.startedAt !== undefined && tool.finishedAt !== undefined && tool.finishedAt >= tool.startedAt);
  }
  const expected = [
    ...active.content.slice(0, 2), ...completedTools,
    { type: "reasoning", turn: 2, index: 0, text: "核对结果" },
    { type: "text", turn: 2, index: 1, text: "现在是中午。" },
    { type: "reasoning", turn: 2, index: 2, text: "计算剩余时间" },
    { type: "text", turn: 2, index: 3, text: "还有十二小时。" },
  ];
  assert.deepEqual(completed.content, expected);
  for (const obsolete of ["text", "reasoning", "tools"]) assert.equal(Object.hasOwn(completed, obsolete), false);
  await service.stop();
  storage.close();
  closed = true;
  const reopened = openSqliteStorage(path);
  try {
    assert.deepEqual(reopened.chat.run(submitted.id)?.content, expected);
    assert.deepEqual(reopened.chat.conversation(conversation.id)?.runs[0]?.content, expected);
    assert.deepEqual(reopened.chat.history(conversation.id), [
      { role: "user", content: input.text },
      firstMessage,
      { role: "tool", toolCallId: "first", name: "clock", content: "12:00", isError: false },
      { role: "tool", toolCallId: "second", name: "clock", content: "12:01", isError: false },
      finalMessage,
    ]);
  } finally { reopened.close(); }
});

for (const { name, emitDeltas, persistent } of [
  { name: "with deltas", emitDeltas: true, persistent: false },
  { name: "without deltas", emitDeltas: false, persistent: false },
  { name: "persistent chat", emitDeltas: false, persistent: true },
]) {
  test(`Pi truncation preserves unfinished content before blocked tools (${name})`, async t => {
    let calls = 0;
    let executions = 0;
    const tool = { ...createBackendTimeTool(), execute: async () => { executions++; return textToolResult("first result"); } };
    const provider: LlmProvider = {
      id: "mock", protocol: "openai-chat", listModels: async () => [{ id: "test-model", name: "Test" }],
      complete: async () => { throw new Error("Runtime uses streaming internally"); },
      async *stream() {
        calls++;
        if (calls === 1) {
          yield { type: "done", result: { providerId: this.id, model: "test-model", finishReason: "tool-calls", message: { role: "assistant", content: [
            { type: "text", text: "已完成的第一步" },
            { type: "tool-call", id: "first", name: tool.name, arguments: {} },
          ] } } };
        } else {
          if (emitDeltas) {
            yield { type: "reasoning-delta", index: 0, text: "第二步的思考草稿" };
            yield { type: "text-delta", index: 1, text: "第二步的正文草稿" };
          }
          yield { type: "done", result: { providerId: this.id, model: "test-model", finishReason: "length", message: { role: "assistant", content: [
            { type: "reasoning", text: "第二步的思考" },
            { type: "text", text: "第二步的截断正文" },
            { type: "tool-call", id: "blocked", name: tool.name, arguments: {} },
          ] } } };
        }
      },
    };
    const models = await mockModels(provider);
    const policy = models.effectivePolicy("chat");
    assert.ok(policy);
    await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
    let path = ":memory:";
    if (persistent) {
      await mkdir(resolve("tmp"), { recursive: true });
      const directory = await mkdtemp(resolve("tmp/truncated-chat-"));
      t.after(() => rm(directory, { recursive: true, force: true }));
      path = resolve(directory, "chat.sqlite");
    }
    const storage = openSqliteStorage(path);
    let closed = false;
    const options = { models, runtime: createPiRuntime(), context: await mockContext(storage.contextCatalog, [tool]) };
    const service = persistent
      ? new PersistentChatService({ ...options, store: storage.persistentChat })
      : new RunService({ ...options, store: storage.chat });
    t.after(async () => { await service.stop(); if (!closed) storage.close(); });
    const input = { requestId: randomUUID(), text: "执行两步" };
    let final: ExecutionSnapshot;
    if (service instanceof RunService) {
      const conversation = service.createConversation();
      const run = service.submit(conversation.id, input);
      const snapshots: RunSnapshot[] = [];
      const finished = Promise.withResolvers<RunSnapshot>();
      service.subscribe(run.id, snapshot => {
        snapshots.push(snapshot);
        if (!isRunActive(snapshot.status)) finished.resolve(snapshot);
      });
      final = await finished.promise;
      assert.deepEqual(service.conversation(conversation.id).runs[0]?.content, final.content);
      assert.equal(storage.chat.run(run.id)?.pendingContent, undefined);
      assert.deepEqual(storage.chat.history(conversation.id), []);
      assert.ok(snapshots.filter(snapshot => snapshot.status === "running").every(snapshot =>
        snapshot.content.every(part => part.type === "tool" || (part.turn === 1 && !part.incomplete))));
      assert.equal(snapshots.filter(snapshot => snapshot.content.some(part => part.type !== "tool" && part.incomplete)).length, 1);
    } else {
      const signal = AbortSignal.timeout(5_000);
      final = service.submit(input);
      while (isRunActive(final.status) && !signal.aborted) final = await service.waitForUpdate(final.id, final.updatedAt, signal);
      assert.deepEqual(service.detail().entries[0]?.run.content, final.content);
      assert.equal(storage.persistentChat.run(final.id)?.pendingContent, undefined);
      assert.deepEqual(storage.persistentChat.history(), []);
      await service.stop();
      storage.close();
      closed = true;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const skipped = db.prepare(`
          SELECT started_at, finished_at FROM persistent_chat_events
          WHERE kind = 'tool_call' AND json_extract(extra_json, '$.providerCallId') = 'blocked'
        `).get();
        assert.equal(skipped?.started_at, null);
        assert.equal(typeof skipped?.finished_at, "number");
      } finally { db.close(); }
    }
    assert.equal(final.error?.code, "limit");
    assert.equal(calls, 2);
    assert.equal(executions, 1, "the truncated tool call must not execute");
    assert.deepEqual(final.content.map(part => part.type), ["text", "tool", "reasoning", "text", "tool"]);
    assert.deepEqual(final.content[0], { type: "text", turn: 1, index: 0, text: "已完成的第一步" });
    assert.deepEqual(final.content.slice(2, 4), [
      { type: "reasoning", turn: 2, index: 0, text: "第二步的思考", incomplete: true },
      { type: "text", turn: 2, index: 1, text: "第二步的截断正文", incomplete: true },
    ]);
    assert.deepEqual(final.content.filter(part => part.type === "tool").map(part => [part.callId, part.status]), [["first", "completed"], ["blocked", "failed"]]);
  });
}

for (const [phase, outcome] of [
  ["execution cancellation", "unknown"], ["registration cancellation", "skipped"], ["registration error", null],
] as const) {
  test(`tool batch persists the outcome of ${phase}, including after reopening SQLite`, { timeout: 5_000 }, async t => {
    await mkdir(resolve("tmp"), { recursive: true });
    const directory = await mkdtemp(resolve("tmp/cancelled-tools-"));
    const path = resolve(directory, "chat.sqlite");
    t.after(() => rm(directory, { recursive: true, force: true }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let executions = 0;
    const tool = { ...createBackendTimeTool(), execute: async () => {
      executions++;
      entered.resolve();
      await release.promise;
      return textToolResult("result");
    } };
    const models = await mockModels({
      id: "mock", protocol: "openai-chat", listModels: async () => [{ id: "test-model", name: "Test" }],
      complete: async () => { throw new Error("Runtime uses streaming internally"); },
      async *stream(request) {
        const ids = phase === "registration error" ? ["first"] : ["first", "second"];
        yield { type: "done", result: {
          providerId: this.id, model: request.model, finishReason: "tool-calls",
          message: { role: "assistant", content: ids.map(id => ({ type: "tool-call", id, name: tool.name, arguments: {} })) },
        } };
      },
    });
    const storage = openSqliteStorage(path);
    const service = new RunService({ store: storage.chat, models, runtime: createPiRuntime(), context: await mockContext(storage.contextCatalog, [tool]) });
    const register = storage.chat.registerTool.bind(storage.chat);
    if (phase !== "execution cancellation") {
      t.mock.method(storage.chat, "registerTool", (...args: Parameters<typeof register>) => {
        if (phase === "registration error") throw new Error("fake-private-storage-error");
        register(...args);
        assert.equal(service.cancel(args[0].id).status, "cancelling");
      });
    }
    let closed = false;
    t.after(async () => { release.resolve(); await service.stop(); if (!closed) storage.close(); });
    const session = service.createConversation();
    const submitted = service.submit(session.id, { requestId: randomUUID(), text: "执行两个工具" });
    const finished = Promise.withResolvers<RunSnapshot>();
    service.subscribe(submitted.id, run => { if (!isRunActive(run.status)) finished.resolve(run); });
    if (phase === "execution cancellation") {
      await entered.promise;
      assert.equal(service.cancel(submitted.id).status, "cancelling");
    }
    const final = await finished.promise;
    assert.equal(executions, phase === "execution cancellation" ? 1 : 0);
    assert.equal(final.status, outcome === null ? "failed" : "cancelled");
    assert.deepEqual(final.content.filter(part => part.type === "tool").map(part => [part.callId, part.status]),
      outcome === null ? [] : [["first", outcome]]);
    if (outcome === null) {
      assert.equal(final.error?.code, "tool-registration");
      assert.doesNotMatch(JSON.stringify(final), /fake-private-storage-error/);
    }
    assert.deepEqual(service.run(final.id), final);
    await service.stop();
    storage.close();
    closed = true;
    const reopened = openSqliteStorage(path);
    try {
      assert.deepEqual(reopened.chat.conversation(session.id)?.runs, [final]);
    } finally { reopened.close(); }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const calls = db.prepare(`
        SELECT json_extract(extra_json, '$.providerCallId') AS call_id,
          json_extract(extra_json, '$.outcome') AS outcome,
          json_extract(extra_json, '$.registeredAt') AS registered_at, started_at, finished_at
        FROM session_chat_events WHERE kind='tool_call' ORDER BY id
      `).all();
      assert.deepEqual(calls.map(row => [row.call_id, row.outcome]), outcome === null ? [["first", null]] : [["first", outcome], ["second", null]]);
      if (outcome !== null) {
        assert.equal(calls[1]?.registered_at, null);
        assert.equal(calls[1]?.started_at, null);
        assert.equal(calls[1]?.finished_at, null);
      }
      const first = calls[0];
      assert.ok(first);
      if (outcome === null) assert.equal(first.registered_at, null);
      else assert.equal(typeof first.registered_at, "number");
      if (outcome === "unknown") assert.equal(typeof first.started_at, "number");
      else assert.equal(first.started_at, null);
      if (outcome === "skipped") assert.equal(typeof first.finished_at, "number");
      else assert.equal(first.finished_at, null);
      assert.equal(db.prepare("SELECT count(*) AS total FROM session_chat_events WHERE kind='tool_result'").get()?.total, 0);
    } finally { db.close(); }
  });
}

test("embedded NUL round-trips through chat retry, snapshots and continuation history", async t => {
  const userText = "查询\u0000完整输入";
  const reply = "答复\u0000完整正文";
  const output = "工具\u0000完整结果";
  const models = await mockModels();
  const storage = openSqliteStorage(":memory:");
  const service = new RunService({ store: storage.chat, models, context: await mockContext(storage.contextCatalog), runtime: { async *run(request, { signal }) {
    const toolCall = { type: "tool-call" as const, id: "clock", name: "clock", arguments: {} };
    yield { type: "assistant-message", turn: 1, message: { role: "assistant", content: [toolCall] } };
    const registeredAt = yield* registerTool(1, toolCall.id, toolCall.name, signal);
    yield { type: "tool-start", turn: 1, toolCallId: toolCall.id, name: toolCall.name, arguments: toolCall.arguments, registeredAt, startedAt: Date.now() };
    yield { type: "tool-end", turn: 1, toolCallId: toolCall.id, name: toolCall.name, ...textToolResult(output), isError: false };
    yield { type: "assistant-message", turn: 2, message: { role: "assistant", content: [{ type: "text", text: reply }] } };
    yield { type: "done", result: { status: "completed", messages: request.messages, turns: 2 } };
  } } });
  t.after(async () => { await service.stop(); storage.close(); });
  const session = service.createConversation();
  const input = { requestId: randomUUID(), text: userText };
  const submitted = service.submit(session.id, input);
  const finished = Promise.withResolvers<RunSnapshot>();
  service.subscribe(submitted.id, run => { if (!isRunActive(run.status)) finished.resolve(run); });
  const final = await finished.promise;
  assert.equal(final.status, "completed");
  assert.deepEqual(service.submit(session.id, input), final);
  assert.deepEqual(service.run(final.id), final);
  assert.deepEqual(final.content.map(part => part.type === "tool" ? part.output : part.text), [output, reply]);
  assert.equal(service.listConversations()[0]?.title, userText);
  const detail = service.conversation(session.id);
  assert.equal(detail.conversation.title, userText);
  assert.equal(detail.messages[0]?.role === "user" && detail.messages[0].text, userText);
  const history = storage.chat.history(session.id);
  assert.equal(history[0]?.content, userText);
  assert.equal(history[2]?.content, output);
  assert.deepEqual(history[3]?.content, [{ type: "text", text: reply }]);
});

test("a provider failure keeps partial reasoning and text at their original positions", async t => {
  const models = await mockModels();
  const storage = openSqliteStorage(":memory:");
  const store = storage.chat;
  const service = new RunService({ store, models, context: await mockContext(storage.contextCatalog), runtime: { async *run() {
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "查询前的判断" };
    yield { type: "text-delta", turn: 1, index: 1, text: "部分回复" };
    throw new Error("mock provider disconnected");
  } } });
  t.after(async () => { await service.stop(); storage.close(); });
  const conversation = service.createConversation();
  const submitted = service.submit(conversation.id, { requestId: randomUUID(), text: "查询" });
  const done = Promise.withResolvers<RunSnapshot>();
  service.subscribe(submitted.id, run => { if (!isRunActive(run.status)) done.resolve(run); });
  const failed = await done.promise;
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.content, [
    { type: "reasoning", turn: 1, index: 0, text: "查询前的判断", incomplete: true },
    { type: "text", turn: 1, index: 1, text: "部分回复", incomplete: true },
  ]);
  assert.deepEqual(service.conversation(conversation.id).runs[0]?.content, failed.content);
  assert.deepEqual(store.history(conversation.id), []);
});

test("reused tool call IDs keep separate display blocks and queryable audit rows across turns", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/tool-audit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "chat.sqlite");
  const models = await mockModels();
  const policy = models.effectivePolicy("chat");
  assert.ok(policy);
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const storage = openSqliteStorage(path);
  const service = new PersistentChatService({ store: storage.persistentChat, models, context: await mockContext(storage.contextCatalog), runtime: { async *run(request, { signal }) {
    for (let turn = 1; turn <= 2; turn++) {
      const primaryCall = { type: "tool-call" as const, id: "reused", name: "clock", arguments: { turn } };
      const extraCall = { type: "tool-call" as const, id: "second", name: "clock", arguments: { turn } };
      const calls = turn === 1 ? [primaryCall, extraCall] : [primaryCall];
      const message = { role: "assistant" as const, content: [{ type: "reasoning" as const, text: `step-${turn}` }, ...calls] };
      yield { type: "assistant-message", turn, message };
      for (const call of calls) {
        const registeredAt = yield* registerTool(turn, call.id, call.name, signal);
        yield { type: "tool-start", turn, toolCallId: call.id, name: call.name, arguments: call.arguments, registeredAt, startedAt: Date.now() };
        yield { type: "tool-end", turn, toolCallId: call.id, name: call.name, ...textToolResult(`result-${turn}-${call.id}`), isError: turn === 2 };
      }
    }
    yield { type: "done", result: {
      status: "failed", turns: 2, messages: request.messages, error: { code: "tool-error", message: "工具执行失败。" },
    } };
  } } });
  try {
    const signal = AbortSignal.timeout(5_000);
    let run = service.submit({ requestId: randomUUID(), text: "check twice" });
    while (isRunActive(run.status) && !signal.aborted) run = await service.waitForUpdate(run.id, run.updatedAt, signal);
    assert.equal(run.status, "failed");
    assert.deepEqual(run.content.map(part => part.type), ["reasoning", "tool", "tool", "reasoning", "tool"]);
    assert.deepEqual(run.content.filter(part => part.type === "tool").map(tool => [tool.status, tool.output]), [
      ["completed", "result-1-reused"], ["completed", "result-1-second"], ["failed", "result-2-reused"],
    ]);
  } finally {
    await service.stop();
    storage.close();
  }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT json_extract(r.extra_json, '$.policy.id') AS policy_id,
             json_extract(r.extra_json, '$.model') AS model,
             json_extract(r.extra_json, '$.error.code') AS error_code,
             json_extract(t.extra_json, '$.providerCallId') AS call_id,
             t.turn, json_extract(t.payload_json, '$.turn') AS argument_turn,
             json_extract(t.extra_json, '$.outcome') AS outcome, result.text,
             t.started_at - json_extract(t.extra_json, '$.registeredAt') AS registration_delay_ms,
             t.finished_at - t.started_at AS duration_ms
      FROM persistent_chat_events AS r
      JOIN persistent_chat_events AS t ON t.run_id = r.id
      JOIN persistent_chat_events AS result ON result.ref_event_id = t.id AND result.run_id = t.run_id AND result.turn = t.turn
      WHERE r.id = r.run_id AND json_extract(r.extra_json, '$.outcome') = 'failed'
        AND r.created_at BETWEEN ? AND ? AND t.kind = 'tool_call' AND t.tool_name = 'clock'
        AND result.kind = 'tool_result'
      ORDER BY t.id
    `).all(0, Date.now());
    assert.deepEqual(rows.map(row => [row.policy_id, row.model, row.error_code, row.call_id, row.turn, row.argument_turn, row.outcome, row.text]), [
      [policy.id, policy.model, "tool-error", "reused", 1, 1, "completed", "result-1-reused"],
      [policy.id, policy.model, "tool-error", "second", 1, 1, "completed", "result-1-second"],
      [policy.id, policy.model, "tool-error", "reused", 2, 2, "failed", "result-2-reused"],
    ]);
    assert.ok(rows.every(row => typeof row.duration_ms === "number" && row.duration_ms >= 0));
    assert.ok(rows.every(row => typeof row.registration_delay_ms === "number" && row.registration_delay_ms >= 0));
    assert.deepEqual(db.prepare("SELECT kind, direction, turn FROM persistent_chat_events ORDER BY id").all()
      .map(row => [row.kind, row.direction, row.turn]), [
      ["user_message", "input", null],
      ["assistant_reasoning", "output", 1], ["tool_call", "output", 1], ["tool_call", "output", 1],
      ["tool_result", "input", 1], ["tool_result", "input", 1],
      ["assistant_reasoning", "output", 2], ["tool_call", "output", 2], ["tool_result", "input", 2],
    ]);
  } finally { db.close(); }
});

for (const status of ["failed", "cancelled", "limited"] as const) {
  test(`${status} publishes unfinished output once while preserving completed steps`, async t => {
    const models = await mockModels();
    const storage = openSqliteStorage(":memory:");
    const store = storage.chat;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = new RunService({ store, models, context: await mockContext(storage.contextCatalog), runtime: { async *run(request) {
      yield { type: "assistant-message", turn: 1, message: { role: "assistant", content: [{ type: "text", text: "已完成的第一步" }] } };
      yield { type: "message-start", turn: 2, createdAt: Date.now() };
      yield { type: "reasoning-delta", turn: 2, index: 0, text: "尚未完成的思考" };
      yield { type: "text-delta", turn: 2, index: 1, text: "尚未完成的正文" };
      reached.resolve();
      await release.promise;
      yield { type: "done", result: { status, turns: 2, messages: request.messages, error: { code: status, message: "本次执行未完成。" } } };
    } } });
    t.after(async () => { release.resolve(); await service.stop(); storage.close(); });
    const conversation = service.createConversation();
    const run = service.submit(conversation.id, { requestId: randomUUID(), text: "执行两步" });
    const snapshots: RunSnapshot[] = [];
    const finished = Promise.withResolvers<RunSnapshot>();
    service.subscribe(run.id, snapshot => {
      snapshots.push(snapshot);
      if (!isRunActive(snapshot.status)) finished.resolve(snapshot);
    });
    await reached.promise;
    const before = service.run(run.id);
    assert.deepEqual(before.content, [{ type: "text", turn: 1, index: 0, text: "已完成的第一步" }]);
    if (status === "cancelled") assert.deepEqual(service.cancel(run.id).content, before.content);
    const controller = new AbortController();
    const waiting = service.waitForUpdate(run.id, before.updatedAt, controller.signal);
    controller.abort();
    assert.deepEqual((await waiting).content, before.content);
    release.resolve();
    const final = await finished.promise;
    assert.deepEqual(final.content, [
      ...before.content,
      { type: "reasoning", turn: 2, index: 0, text: "尚未完成的思考", incomplete: true },
      { type: "text", turn: 2, index: 1, text: "尚未完成的正文", incomplete: true },
    ]);
    assert.equal(final.activity, undefined);
    assert.equal(snapshots.filter(snapshot => snapshot.content.some(part => part.type !== "tool" && part.incomplete)).length, 1);
    assert.deepEqual(store.history(conversation.id), []);
  });
}

test("restart publishes persisted unfinished content with an interruption marker", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/run-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "chat.sqlite");
  const storage = openSqliteStorage(path);
  const store = storage.chat;
  const conversation = store.createConversation();
  const input = { requestId: randomUUID(), text: "test" };
  const run = store.startRun({
    conversationId: conversation.id, requestId: input.requestId, providerId: "mock", model: "mock",
    status: "running", turns: 0, createdAt: 1, updatedAt: 1, content: [],
  }, input);
  const text = { type: "text" as const, turn: 1, index: 0, text: "完整消息" };
  const tool = { type: "tool" as const, callId: "blocked", name: "clock", arguments: "{}", status: "running" as const, registeredAt: 3, startedAt: 4 };
  store.updateRun({ ...run, turns: 1, updatedAt: 2, messageCreatedAt: 2, content: [text] }, undefined, {
    type: "assistant-message", turn: 1, message: { role: "assistant", content: [
      { type: "text", text: text.text },
      { type: "tool-call", id: tool.callId, name: tool.name, arguments: {} },
    ] },
  });
  const pending = { type: "text" as const, turn: 2, index: 0, text: "重启前的半截消息" };
  const abandoned = {
    ...run, turns: 1, updatedAt: 4, messageCreatedAt: 2,
    activity: { type: "tool" as const, callId: "blocked", name: "clock" },
    content: [text, tool],
    pendingContent: { insertAt: 2, parts: [pending] },
  };
  store.registerTool(run, { turn: 1, toolCallId: tool.callId, name: tool.name }, tool.registeredAt);
  store.updateRun(abandoned, { type: "started", turn: 1, tool });
  assert.deepEqual(store.conversation(conversation.id)?.runs[0]?.content, abandoned.content);
  storage.close();
  const recoveredStorage = openSqliteStorage(path);
  const recoveredStore = recoveredStorage.chat;
  const service = new RunService({
    store: recoveredStore, models: await mockModels(), context: await mockContext(recoveredStorage.contextCatalog),
    runtime: { async *run() { throw new Error("Must not resume"); } },
  });
  t.after(async () => { await service.stop(); recoveredStorage.close(); });
  const recovered = service.run(run.id);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.error?.code, "interrupted");
  assert.equal(recovered.activity, undefined);
  assert.deepEqual(recovered.content, [
    text, { ...tool, status: "unknown" }, { ...pending, incomplete: true },
  ]);
  assert.equal(recoveredStore.run(run.id)?.pendingContent, undefined);
  assert.deepEqual(service.conversation(conversation.id).runs[0], recovered);
  assert.deepEqual(recoveredStore.history(conversation.id), []);
});

for (const [action, status, code] of [
  ["finish reading", "completed", undefined],
  ["timeout", "limited", "timeout"],
  ["cancel", "cancelled", "cancelled"],
  ["shutdown", "interrupted", "interrupted"],
] as const) {
  test(`history image loading shares the task deadline and respects ${action}`, { timeout: 3000 }, async t => {
    const storage = openSqliteStorage(":memory:");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Buffer>();
    let reads = 0;
    const context = await mockContext(storage.contextCatalog, [], async () => {
      reads++;
      entered.resolve();
      return release.promise;
    });
    const budgets: (number | undefined)[] = [];
    const runtime: AgentRuntime = { async *run(request) {
      budgets.push(request.timeoutMs);
      yield { type: "done", result: { status: "completed", turns: 1, messages: request.messages } };
    } };
    const service = new RunService({ store: storage.chat, models: await mockModels(), context, runtime,
      limits: { timeoutMs: 100, maxTurns: 2 } });
    const bytes = Buffer.from("image");
    t.after(async () => { release.resolve(bytes); await service.stop(); storage.close(); });
    const id = service.createConversation().id;
    const info = { id: "user_" + "a".repeat(64), mimeType: "image/webp" as const, width: 1, height: 1, byteSize: bytes.length };
    const first = service.submit(id, { requestId: randomUUID(), text: "", imageIds: [info.id, info.id],
      loadedImages: [{ info, bytes }, { info, bytes }] });
    assert.equal((await service.waitForUpdate(first.id, first.updatedAt, t.signal)).status, "completed");

    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const next = service.submit(id, { requestId: randomUUID(), text: "继续" });
    const finished = Promise.withResolvers<RunSnapshot>();
    service.subscribe(next.id, run => { if (!isRunActive(run.status)) finished.resolve(run); });
    await entered.promise;
    now = action === "timeout" ? 100 : 35;
    t.mock.timers.tick(now);
    if (action === "finish reading") release.resolve(bytes);
    if (action === "cancel") assert.equal(service.cancel(next.id).status, "cancelling");
    if (action === "shutdown") await service.stop();
    const final = await finished.promise;
    assert.equal(final.status, status);
    assert.equal(final.error?.code, code);
    assert.equal(storage.chat.runStatus(id), "idle");
    // A late file must not load the next attachment, start inference or change the saved outcome.
    release.resolve(bytes);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reads, action === "finish reading" ? 2 : 1);
    assert.deepEqual(budgets, action === "finish reading" ? [100, 65] : [100]);
    assert.deepEqual(service.run(next.id), final);
  });
}

test("tool images stay attached to the tool in chat history without storing inline bytes", async t => {
  const storage = openSqliteStorage(":memory:");
  const data = "aW1hZ2UtYnl0ZXM=";
  const tool = {
    name: "view_image", description: "Return an image", parameters: { type: "object" },
    async execute() {
      return { content: [{ type: "text" as const, text: "example" }, { type: "image" as const, mimeType: "image/webp", data }] };
    },
  };
  const models = await mockModels({
    id: "mock", protocol: "openai-chat", listModels: async () => [{ id: "test-model", name: "Test" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(request) {
      const last = request.messages.at(-1);
      const base = { providerId: "mock", model: request.model };
      if (last?.role === "user") {
        yield { type: "done", result: { ...base, finishReason: "tool-calls", message: {
          role: "assistant", content: [{ type: "tool-call", name: tool.name, arguments: {}, id: "image-1" }],
        } } };
      } else {
        assert.deepEqual(last?.content, (await tool.execute()).content);
        yield { type: "done", result: { ...base, finishReason: "stop", message: {
          role: "assistant", content: [{ type: "text", text: "OK" }],
        } } };
      }
    },
  });
  const service = new RunService({ store: storage.chat, models, runtime: createPiRuntime(), context: await mockContext(storage.contextCatalog, [tool]) });
  t.after(async () => { await service.stop(); storage.close(); });
  const session = service.createConversation();
  let run = service.submit(session.id, { requestId: randomUUID(), text: "看图" });
  const signal = AbortSignal.timeout(5000);
  while (isRunActive(run.status) && !signal.aborted) run = await service.waitForUpdate(run.id, run.updatedAt, signal);
  assert.equal(run.status, "completed");
  const history = storage.chat.history(session.id);
  assert.deepEqual(history.map(message => message.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal(history[2]?.role === "tool" && history[2].toolCallId, "image-1");
  assert.equal(history[2]?.content, "example\n[图片 image/webp]");
  assert.ok(!JSON.stringify(service.conversation(session.id)).includes(data));
});
