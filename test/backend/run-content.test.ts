import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import type { RunSnapshot } from "../../src/api/contracts.ts";
import type { AgentRuntime } from "../../src/runtime/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { SqliteChatStore } from "../../src/storage/index.ts";
import { ProviderRegistry } from "../../src/provider/index.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

async function mockModels() {
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "Test model" }],
    complete: async () => { throw new Error("Fake runtime does not call model"); },
    stream: async function* () { throw new Error("Fake runtime does not call model"); },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  await configureChat(models);
  return models;
}

test("ordered content survives streaming, final reconciliation, multiple tools, and SQLite reload", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/run-content-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "chat.sqlite");
  const models = await mockModels();
  const store = new SqliteChatStore(path);
  let closed = false;
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const runtime: AgentRuntime = { async *run(request) {
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "先查询" };
    yield { type: "reasoning-delta", turn: 1, index: 0, text: "时间" };
    yield { type: "text-delta", turn: 1, index: 1, text: "正在查询" };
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
  t.after(async () => { gate.resolve(); await service.stop(); if (!closed) store.close(); });
  const conversation = service.createConversation();
  const submitted = service.submit(conversation.id, { requestId: randomUUID(), text: "查询时间" });
  const snapshots: RunSnapshot[] = [];
  service.subscribe(submitted.id, run => snapshots.push(run));
  await reached.promise;
  const streaming = service.run(submitted.id);
  assert.deepEqual(streaming.content.slice(0, 2), [
    { type: "reasoning", turn: 1, index: 0, text: "先查询时间" },
    { type: "text", turn: 1, index: 1, text: "正在查询时间。" },
  ]);
  assert.equal(streaming.content.length, 3);
  const streamingTool = streaming.content[2];
  assert.ok(streamingTool?.type === "tool");
  assert.equal(streamingTool.callId, "first");
  assert.equal(streamingTool.status, "running");
  const done = Promise.withResolvers<RunSnapshot>();
  const unsubscribe = service.subscribe(submitted.id, run => { if (run.status !== "running") done.resolve(run); });
  gate.resolve();
  const completed = await done.promise;
  unsubscribe();
  assert.equal(completed.status, "completed");
  assert.ok(snapshots.some(run => JSON.stringify(run.content) === JSON.stringify([
    { type: "reasoning", turn: 1, index: 0, text: "先查询时间" },
    { type: "text", turn: 1, index: 1, text: "正在查询" },
  ])));
  const completedTools = completed.content.filter(part => part.type === "tool");
  assert.deepEqual(completedTools.map(tool => [tool.callId, tool.status, tool.output]), [
    ["first", "completed", "12:00"], ["second", "completed", "12:01"],
  ]);
  for (const tool of completedTools) assert.ok(tool.finishedAt !== undefined && tool.finishedAt >= tool.startedAt);
  const expected = [
    ...streaming.content.slice(0, 2), ...completedTools,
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
    { type: "reasoning", turn: 1, index: 0, text: "查询前的判断" },
    { type: "text", turn: 1, index: 1, text: "部分回复" },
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
