import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { RunSnapshot } from "../../src/api/contracts.ts";
import { createPiRuntime, type AgentRuntime } from "../../src/runtime/index.ts";
import { createBackendTimeTool } from "../../src/tools/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { SqliteChatStore } from "../../src/storage/index.ts";
import { ProviderRegistry, type LlmProvider } from "../../src/provider/index.ts";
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

test("model messages publish atomically before task completion and survive multiple tools and SQLite reload", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/run-content-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "chat.sqlite");
  const models = await mockModels();
  const store = new SqliteChatStore(path);
  let closed = false;
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const partial = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const runtime: AgentRuntime = { async *run(request) {
    yield { type: "message-start", turn: 1, createdAt: Date.now() };
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "先查询" };
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "时间" };
    yield { type: "text-delta", turn: 1, index: 1, text: "正在查询" };
    partial.resolve();
    await publish.promise;
    yield { type: "assistant-message", turn: 1, message: { role: "assistant", content: [
      { type: "reasoning", text: "先查询时间" }, { type: "text", text: "正在查询时间。" },
      { type: "tool-call", id: "first", name: "clock", arguments: {} },
      { type: "tool-call", id: "second", name: "clock", arguments: {} },
    ] } };
    yield { type: "tool-start", toolCallId: "first", name: "clock", arguments: {} };
    reached.resolve();
    await gate.promise;
    yield { type: "tool-end", toolCallId: "first", name: "clock", content: "12:00", isError: false };
    yield { type: "tool-start", toolCallId: "second", name: "clock", arguments: {} };
    yield { type: "tool-end", toolCallId: "second", name: "clock", content: "12:01", isError: false };
    // The final message includes blocks that weren't streamed, interleaved within one turn.
    const message = { role: "assistant" as const, content: [
      { type: "reasoning" as const, text: "核对结果" }, { type: "text" as const, text: "现在是中午。" },
      { type: "reasoning" as const, text: "计算剩余时间" }, { type: "text" as const, text: "还有十二小时。" },
    ] };
    yield { type: "assistant-message", turn: 2, message };
    yield { type: "done", result: { status: "completed", turns: 2, messages: [...request.messages, message] } };
  } };
  const service = new RunService({ store, models, runtime, tools: [] });
  t.after(async () => { publish.resolve(); gate.resolve(); await service.stop(); if (!closed) store.close(); });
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
  const unsubscribe = service.subscribe(submitted.id, run => { if (run.status !== "running") done.resolve(run); });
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
  for (const tool of completedTools) assert.ok(tool.finishedAt !== undefined && tool.finishedAt >= tool.startedAt);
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
  store.close();
  closed = true;
  const reopened = new SqliteChatStore(path);
  try {
    assert.deepEqual(reopened.run(submitted.id)?.content, expected);
    assert.deepEqual(reopened.conversation(conversation.id)?.runs[0]?.content, expected);
  } finally { reopened.close(); }
});

for (const emitDeltas of [true, false]) {
  test(`Pi truncation preserves unfinished content before blocked tools (${emitDeltas ? "with" : "without"} deltas)`, async t => {
    let calls = 0;
    let executions = 0;
    const tool = { ...createBackendTimeTool(), execute: async () => { executions++; return "first result"; } };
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
    const store = new SqliteChatStore(":memory:");
    const service = new RunService({ store, models: await mockModels(provider), runtime: createPiRuntime(), tools: [tool] });
    t.after(async () => { await service.stop(); store.close(); });
    const conversation = service.createConversation();
    const run = service.submit(conversation.id, { requestId: randomUUID(), text: "执行两步" });
    const snapshots: RunSnapshot[] = [];
    const finished = Promise.withResolvers<RunSnapshot>();
    service.subscribe(run.id, snapshot => {
      snapshots.push(snapshot);
      if (snapshot.status !== "running") finished.resolve(snapshot);
    });
    const final = await finished.promise;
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
    assert.ok(snapshots.filter(snapshot => snapshot.status === "running").every(snapshot =>
      snapshot.content.every(part => part.type === "tool" || (part.turn === 1 && !part.incomplete))));
    assert.equal(snapshots.filter(snapshot => snapshot.content.some(part => part.type !== "tool" && part.incomplete)).length, 1);
    assert.deepEqual(service.conversation(conversation.id).runs[0]?.content, final.content);
    assert.equal(store.run(run.id)?.pendingContent, undefined);
    assert.deepEqual(store.history(conversation.id), []);
  });
}

test("a provider failure keeps partial reasoning and text at their original positions", async t => {
  const models = await mockModels();
  const store = new SqliteChatStore(":memory:");
  const service = new RunService({ store, models, tools: [], runtime: { async *run() {
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "查询前的判断" };
    yield { type: "text-delta", turn: 1, index: 1, text: "部分回复" };
    throw new Error("mock provider disconnected");
  } } });
  t.after(async () => { await service.stop(); store.close(); });
  const conversation = service.createConversation();
  const submitted = service.submit(conversation.id, { requestId: randomUUID(), text: "查询" });
  const done = Promise.withResolvers<RunSnapshot>();
  service.subscribe(submitted.id, run => { if (run.status !== "running") done.resolve(run); });
  const failed = await done.promise;
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.content, [
    { type: "reasoning", turn: 1, index: 0, text: "查询前的判断", incomplete: true },
    { type: "text", turn: 1, index: 1, text: "部分回复", incomplete: true },
  ]);
  assert.deepEqual(service.conversation(conversation.id).runs[0]?.content, failed.content);
  assert.deepEqual(store.history(conversation.id), []);
});

test("reused tool call IDs across turns keep each execution's result in its own position", async t => {
  const models = await mockModels();
  const store = new SqliteChatStore(":memory:");
  const service = new RunService({ store, models, tools: [], runtime: { async *run(request) {
    const history = [...request.messages];
    for (let turn = 1; turn <= 2; turn++) {
      const message = { role: "assistant" as const, content: [
        { type: "reasoning" as const, text: `step-${turn}` },
        { type: "tool-call" as const, id: "reused", name: "clock", arguments: {} },
      ] };
      yield { type: "assistant-message", turn, message };
      yield { type: "tool-start", toolCallId: "reused", name: "clock", arguments: {} };
      yield { type: "tool-end", toolCallId: "reused", name: "clock", content: `result-${turn}`, isError: false };
      history.push(message, { role: "tool", toolCallId: "reused", name: "clock", content: `result-${turn}` });
    }
    yield { type: "done", result: { status: "completed", turns: 2, messages: history } };
  } } });
  t.after(async () => { await service.stop(); store.close(); });
  const submitted = service.submit(service.createConversation().id, { requestId: randomUUID(), text: "check twice" });
  const done = Promise.withResolvers<RunSnapshot>();
  service.subscribe(submitted.id, run => { if (run.status !== "running") done.resolve(run); });
  const completed = await done.promise;
  assert.deepEqual(completed.content.map(part => part.type), ["reasoning", "tool", "reasoning", "tool"]);
  assert.deepEqual(completed.content.filter(part => part.type === "tool").map(tool => [tool.status, tool.output]), [
    ["completed", "result-1"], ["completed", "result-2"],
  ]);
});

for (const status of ["failed", "cancelled", "limited"] as const) {
  test(`${status} publishes unfinished output once while preserving completed steps`, async t => {
    const models = await mockModels();
    const store = new SqliteChatStore(":memory:");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = new RunService({ store, models, tools: [], runtime: { async *run(request) {
      yield { type: "assistant-message", turn: 1, message: { role: "assistant", content: [{ type: "text", text: "已完成的第一步" }] } };
      yield { type: "message-start", turn: 2, createdAt: Date.now() };
      yield { type: "reasoning-delta", turn: 2, index: 0, text: "尚未完成的思考" };
      yield { type: "text-delta", turn: 2, index: 1, text: "尚未完成的正文" };
      reached.resolve();
      await release.promise;
      yield { type: "done", result: { status, turns: 2, messages: request.messages, error: { code: status, message: "本次执行未完成。" } } };
    } } });
    t.after(async () => { release.resolve(); await service.stop(); store.close(); });
    const conversation = service.createConversation();
    const run = service.submit(conversation.id, { requestId: randomUUID(), text: "执行两步" });
    const snapshots: RunSnapshot[] = [];
    const finished = Promise.withResolvers<RunSnapshot>();
    service.subscribe(run.id, snapshot => {
      snapshots.push(snapshot);
      if (snapshot.status !== "running") finished.resolve(snapshot);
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
  const store = new SqliteChatStore(path);
  const conversation = store.createConversation();
  const run = {
    id: randomUUID(), conversationId: conversation.id, requestId: randomUUID(), providerId: "mock", model: "mock",
    status: "running" as const, turns: 1, createdAt: 1, updatedAt: 2,
    activity: { type: "tool" as const, callId: "blocked", name: "clock" },
    content: [
      { type: "text" as const, turn: 1, index: 0, text: "完整消息" },
      { type: "tool" as const, callId: "blocked", name: "clock", arguments: "{}", status: "running" as const, startedAt: 3 },
    ],
    pendingContent: { insertAt: 1, parts: [{ type: "text" as const, turn: 2, index: 0, text: "重启前的半截消息" }] },
  };
  store.startRun(run, { requestId: run.requestId, text: "test" });
  assert.deepEqual(store.conversation(conversation.id)?.runs[0]?.content, run.content);
  store.close();
  const recoveredStore = new SqliteChatStore(path);
  const service = new RunService({ store: recoveredStore, models: await mockModels(), tools: [], runtime: { async *run() { throw new Error("Must not resume"); } } });
  t.after(async () => { await service.stop(); recoveredStore.close(); });
  const recovered = service.run(run.id);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.error?.code, "interrupted");
  assert.equal(recovered.activity, undefined);
  assert.deepEqual(recovered.content, [
    run.content[0], { ...run.pendingContent.parts[0], incomplete: true },
    { ...run.content[1], status: "failed", finishedAt: recovered.finishedAt },
  ]);
  assert.equal(recoveredStore.run(run.id)?.pendingContent, undefined);
  assert.deepEqual(service.conversation(conversation.id).runs[0], recovered);
  assert.deepEqual(recoveredStore.history(conversation.id), []);
});
