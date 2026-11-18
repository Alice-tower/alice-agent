import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLIENT_SESSION_HEADER, ClientSessionResultSchema } from "../../src/api/contracts.ts";
import { ClientSessions } from "../../src/backend/client-sessions.ts";
import { createBackendServer } from "../../src/backend/server.ts";
import { RunService } from "../../src/runs/index.ts";
import { SqliteChatStore } from "../../src/storage/index.ts";
import { ProviderRegistry, type LlmProvider, type ProviderMessage } from "../../src/provider/index.ts";
import type { AgentRuntime, RuntimeRequest, RuntimeServices } from "../../src/runtime/index.ts";
import { ConversationSchema, RunSchema, type RunSnapshot } from "../../src/api/contracts.ts";

import { memoryModelConfiguration, configureChat } from "./model-fixture.ts";

const token = "test-backend-token-0123456789";
const input = () => ({ requestId: randomUUID(), text: "你好" });
const runText = (run: RunSnapshot) => run.content.filter(part => part.type === "text").map(part => part.text).join("");

test("model message creation time stays fixed across bursts and consecutive requests", async t => {
  let round = 0;
  const startTimes: number[] = [];
  const runtime: AgentRuntime = { run: async function* (request) {
    const index = ++round;
    const createdAt = Date.now(); startTimes.push(createdAt);
    yield { type: "message-start", turn: 1, createdAt };
    if (index === 1) for (let i = 0; i < 500; i++) yield { type: "text-delta", turn: 1, index: 0, text: "x" };
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text: `answer-${index}` }] };
    yield { type: "assistant-message", turn: 1, message };
    yield { type: "done", result: { status: "completed", turns: 1, messages: [...request.messages, message] } };
  } };
  const api = await fixture(t, runtime);
  const conversation = await api.create();
  const first = await api.submit(conversation.id, { ...input(), text: "question-1" });
  await api.wait(first.id, "completed");
  const second = await api.submit(conversation.id, { ...input(), text: "question-2" });
  await api.wait(second.id, "completed");
  const detail = api.service.conversation(conversation.id);
  assert.deepEqual(detail.messages.map(message => message.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(detail.messages.filter(message => message.role === "user").map(message => message.text), ["question-1", "question-2"]);
  assert.deepEqual(detail.runs.map(runText), ["answer-1", "answer-2"]);
  assert.equal(detail.messages[1]?.createdAt, startTimes[0]);
  assert.equal(detail.messages[3]?.createdAt, startTimes[1]);
  const run = api.service.run(first.id);
  assert.equal(run.messageCreatedAt, startTimes[0]);
  assert.ok(run.firstOutputAt !== undefined && run.firstOutputAt >= run.messageCreatedAt!);
  assert.ok(run.finishedAt !== undefined && run.finishedAt >= run.firstOutputAt!);
});

function mockProviders() {
  const provider: LlmProvider = {
    id: "mock", protocol: "openai-chat",
    listModels: async () => [{ id: "test-model", name: "Test model" }],
    complete: async () => { throw new Error("Fake runtime does not call model"); },
    stream: async function* () { throw new Error("Fake runtime does not call model"); },
  };
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({ ...provider, id: config.id }) }]);
  return registry;
}

function controlledRuntime() {
  const gate = Promise.withResolvers<void>();
  const requests: RuntimeRequest[] = [];
  let cancellations = 0;
  const runtime: AgentRuntime = {
    async *run(request, services) {
      requests.push(structuredClone(request));
      yield { type: "text-delta", text: "回复", index: 0, turn: 1 };
      await new Promise<void>(resolve => {
        const done = () => { services.signal?.removeEventListener("abort", aborted); resolve(); };
        const aborted = () => { cancellations++; done(); };
        if (services.signal?.aborted) aborted();
        else { services.signal?.addEventListener("abort", aborted, { once: true }); void gate.promise.then(done); }
      });
      const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "回复" }] };
      yield { type: "assistant-message", message, turn: 1 };
      yield { type: "done", result: { status: services.signal?.aborted ? "cancelled" : "completed", turns: 1, messages: [...request.messages, message] } };
    },
  };
  return { runtime, gate, requests, cancellations: () => cancellations };
}

async function fixture(t: TestContext, runtime: AgentRuntime, store = new SqliteChatStore(":memory:"), sessions = new ClientSessions()) {
  const providers = mockProviders();
  const { models } = await memoryModelConfiguration(providers);
  const { provider, policy } = await configureChat(models);
  const service = new RunService({ store, models, runtime, tools: [] });
  const server = createBackendServer({ token, service, models, toolNames: [], sessions });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const base = `http://127.0.0.1:${address.port}/api/v2`;
  t.after(async () => {
    await service.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });
  const acquired = ClientSessionResultSchema.parse(await (await fetch(base + "/client-session", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ attemptId: randomUUID() }),
  })).json());
  assert.equal(acquired.status, "connected");
  if (acquired.status !== "connected") throw new Error("Expected connection");
  const credential = acquired.credential;
  const request = (path: string, body?: unknown, key = token) => fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${key}`, [CLIENT_SESSION_HEADER]: credential, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const create = async () => ConversationSchema.parse(await (await request("/conversations", {})).json());
  const submit = async (conversationId: string, body = input()) => RunSchema.parse(await (await request(`/conversations/${conversationId}/messages`, body)).json());
  const wait = async (id: string, status: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = RunSchema.parse(await (await request(`/runs/${id}`)).json());
      if (result.status === status) return result;
      await delay(10);
    }
    throw new Error(`Run did not reach ${status}`);
  };
  return { request, create, submit, wait, service, store, models, provider, policy, base, credential, sessions };
}

test("API requires bearer authentication, reports version and validates requests", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  assert.equal((await api.request("/info", undefined, "wrong-token")).status, 401);
  const info = await (await api.request("/info")).json();
  assert.equal(info.version, 2);
  const old = await fetch(api.base.replace("/api/v2", "/api/v1") + "/info", {
    headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: api.credential },
  });
  assert.equal(old.status, 404);
  assert.deepEqual(info.chatPolicy, { id: api.policy.id, name: "Test policy" });
  assert.doesNotMatch(JSON.stringify(info), /test-backend-token|baseUrl|apiKey/);
  assert.equal((await api.request("/conversations", { extra: true })).status, 400);
  assert.equal((await api.request("/does-not-exist")).status, 404);
  assert.equal((await api.request("/conversations/not-real")).status, 404);
  assert.equal((await api.request(`/providers/${api.provider.id}/models`)).status, 200);
  assert.equal((await api.request(`/providers/${randomUUID()}/models`)).status, 404);
  const conversation = await api.create();
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, { ...input(), text: "" })).status, 400);
  assert.equal(controlled.requests.length, 0);
});

test("oversized request bodies return a bounded API error without starting a task", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const response = await api.request(`/conversations/${conversation.id}/messages`, { ...input(), text: "a".repeat(140_000) });
  assert.equal(response.status, 413);
  assert.equal(controlled.requests.length, 0);
});

test("submitting retries is idempotent, changed payload conflicts, and same conversation is serialized", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const body = input();
  const first = await api.submit(conversation.id, body);
  const retry = await api.submit(conversation.id, body);
  assert.equal(retry.id, first.id);
  assert.equal(controlled.requests.length, 1);
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, { ...body, text: "changed" })).status, 409);
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, input())).status, 409);
  controlled.gate.resolve();
  await api.wait(first.id, "completed");
  const detail = api.service.conversation(conversation.id);
  assert.equal(detail.messages.filter(message => message.role === "user").length, 1);
  assert.equal(detail.messages.filter(message => message.role === "assistant").length, 1);
  const second = await api.submit(conversation.id);
  await api.wait(second.id, "completed");
  assert.equal(controlled.requests.length, 2);
  assert.ok(controlled.requests[1]?.messages.some(message => message.role === "assistant"));
});

test("chat resolves its policy on the backend and freezes parameters across edits and idempotent retries", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  await api.models.setUsage("default", { primaryPolicyId: api.policy.id });
  await api.models.setUsage("chat", { primaryPolicyId: null });
  await api.models.savePolicy({ name: "First", providerId: api.provider.id, model: "test-model", parameters: { temperature: 0, topP: 0.8, maxOutputTokens: 50 } }, api.policy.id);
  const conversation = await api.create();
  const body = input();
  const first = await api.submit(conversation.id, body);
  await api.models.savePolicy({ name: "Edited", providerId: api.provider.id, model: "test-model", parameters: { temperature: 0.7 } }, api.policy.id);
  const retry = await api.submit(conversation.id, body);
  assert.equal(retry.id, first.id);
  assert.equal(retry.policy?.name, "First");
  assert.deepEqual(retry.policy?.parameters, { temperature: 0, topP: 0.8, maxOutputTokens: 50 });
  controlled.gate.resolve(); await api.wait(first.id, "completed");
  const second = await api.submit(conversation.id); await api.wait(second.id, "completed");
  assert.equal(second.policy?.name, "Edited");
  assert.deepEqual(second.policy?.parameters, { temperature: 0.7 });
  assert.equal(controlled.requests[0]?.temperature, 0);
  assert.equal(controlled.requests[0]?.topP, 0.8);
  assert.equal(controlled.requests[0]?.maxOutputTokens, 50);
  assert.equal(controlled.requests[1]?.maxOutputTokens, undefined);
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, { ...input(), providerId: api.provider.id, model: "override" })).status, 400);
});

test("failed policy and usage persistence leaves the entire reference graph unchanged", async () => {
  const registry = mockProviders();
  const { models, store } = await memoryModelConfiguration(registry);
  const { provider, policy } = await configureChat(models);
  const unused = await models.savePolicy({ name: "Unused", providerId: provider.id, model: "test-model", parameters: {} });
  const before = models.settings();
  store.save = async () => { throw new Error("disk full"); };
  await assert.rejects(() => models.savePolicy({ name: "Changed", providerId: provider.id, model: "test-model", parameters: { temperature: 1 } }, policy.id), /disk full/);
  await assert.rejects(() => models.setUsage("chat", { primaryPolicyId: unused.id }), /disk full/);
  await assert.rejects(() => models.setUsage("default", { primaryPolicyId: unused.id }), /disk full/);
  await assert.rejects(() => models.removePolicy(unused.id), /disk full/);
  assert.deepEqual(models.settings(), before);
  assert.equal(models.resolve("chat").policy.id, policy.id);
});

test("JSON updates wait for a published step, and disconnecting a wait does not cancel the run", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  const current = RunSchema.parse(await (await api.request(`/runs/${run.id}`)).json());
  assert.deepEqual(current.content, []);
  const subscribed = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const original = api.service.subscribe.bind(api.service);
  api.service.subscribe = (id, listener) => {
    const unsubscribe = original(id, listener);
    subscribed.resolve();
    return () => { unsubscribe(); released.resolve(); };
  };
  const controller = new AbortController();
  const pending = fetch(api.base + `/runs/${run.id}?after=${current.updatedAt}`, {
    headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: api.credential }, signal: controller.signal,
  });
  const aborted = assert.rejects(pending, error => error instanceof DOMException && error.name === "AbortError");
  await subscribed.promise;
  controller.abort();
  await aborted;
  await released.promise;
  assert.equal(controlled.cancellations(), 0);
  controlled.gate.resolve();
  const final = await api.wait(run.id, "completed");
  assert.equal(runText(final), "回复");
  const reconnect = await api.request(`/runs/${run.id}?after=${final.updatedAt}`);
  assert.match(reconnect.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(RunSchema.parse(await reconnect.json()).status, "completed");
  assert.equal(controlled.cancellations(), 0);
  assert.equal((await api.request(`/runs/${run.id}/events`)).status, 404);
  assert.equal((await api.request(`/runs/${run.id}?after=invalid`)).status, 400);
});

test("large complete messages are delivered as one JSON snapshot", async t => {
  const output = "长文本".repeat(90_000);
  const runtime: AgentRuntime = { async *run(request) {
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text: output }] };
    yield { type: "assistant-message", message, turn: 1 };
    yield { type: "done", result: { status: "completed", turns: 1, messages: [...request.messages, message] } };
  } };
  const api = await fixture(t, runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  await api.wait(run.id, "completed");
  const received = RunSchema.parse(await (await api.request(`/runs/${run.id}`)).json());
  assert.equal(received.status, "completed");
  assert.equal(runText(received), output);
});

test("observer failures cannot turn a successful task into a failed one", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  api.service.subscribe(run.id, () => { throw new Error("broken observer"); });
  controlled.gate.resolve();
  await api.wait(run.id, "completed");
  assert.equal(api.service.conversation(conversation.id).messages.filter(message => message.role === "assistant").length, 1);
});

test("explicit cancellation reaches a terminal state and does not poison subsequent turns", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  assert.equal((await api.request(`/runs/${run.id}/cancel`, {})).status, 200);
  await api.wait(run.id, "cancelled");
  assert.equal(controlled.cancellations(), 1);
  controlled.gate.resolve();
  const next = await api.submit(conversation.id);
  await api.wait(next.id, "completed");
  assert.ok(!controlled.requests[1]?.messages.some(message => message.role === "assistant"));
});

test("runtime failure is persisted with a safe error and never saved as continuation history", async t => {
  const runtime: AgentRuntime = { async *run() { yield { type: "text-delta", text: "partial", index: 0, turn: 1 }; throw new Error("secret-token-and-private-prompt"); } };
  const api = await fixture(t, runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  const failed = await api.wait(run.id, "failed");
  assert.equal(runText(failed), "partial");
  assert.doesNotMatch(JSON.stringify(failed), /secret-token-and-private-prompt/);
  assert.deepEqual(api.store.history(conversation.id), []);
  assert.equal(api.service.conversation(conversation.id).messages.length, 2);
});

test("final assistant messages reconcile the displayed result even when no deltas were emitted", async t => {
  const runtime: AgentRuntime = { async *run(request) {
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "Final answer" }] };
    yield { type: "assistant-message", message, turn: 1 };
    yield { type: "done", result: { status: "completed", turns: 1, messages: [...request.messages, message] } };
  } };
  const api = await fixture(t, runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  const final = await api.wait(run.id, "completed");
  assert.equal(runText(final), "Final answer");
  assert.deepEqual(api.service.conversation(conversation.id).runs.at(-1)?.content, final.content);
});

test("SQLite restart preserves conversations and marks abandoned runs interrupted without replaying tools", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/backend-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "test.sqlite");
  const store = new SqliteChatStore(path);
  const conversation = store.createConversation();
  const submitted = input();
  const run: RunSnapshot = {
    id: randomUUID(), conversationId: conversation.id, requestId: submitted.requestId, providerId: "mock", model: "test-model",
    status: "running", turns: 1,
    content: [
      { type: "text", turn: 1, index: 0, text: "before crash" },
      { type: "tool", callId: "call-a", name: "read_clock", arguments: "{}", status: "running", startedAt: Date.now() },
    ], createdAt: Date.now(), updatedAt: Date.now(),
  };
  store.startRun(run, submitted);
  store.close();
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime, new SqliteChatStore(path));
  const recovered = api.service.run(run.id);
  assert.equal(recovered.status, "interrupted");
  const recoveredTool = recovered.content.find(part => part.type === "tool");
  assert.equal(recoveredTool?.status, "failed");
  assert.deepEqual(recovered.content, [run.content[0], { ...run.content[1], status: "failed", finishedAt: recovered.finishedAt }]);
  assert.equal(controlled.requests.length, 0);
  assert.equal(api.service.conversation(conversation.id).messages.length, 2);
  assert.deepEqual(api.store.history(conversation.id), []);
});

test("a second SQLite owner is rejected without interrupting the live owner's task", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/backend-owner-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "test.sqlite");
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime, new SqliteChatStore(path));
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  assert.throws(() => {
    const second = new SqliteChatStore(path);
    try { second.interruptRunning(); } finally { second.close(); }
  }, /locked|busy/i);
  assert.equal(api.service.run(run.id).status, "running");
  assert.equal(controlled.cancellations(), 0);
  controlled.gate.resolve();
  await api.wait(run.id, "completed");
});

test("all business endpoints require a live client session, and a second connection requires explicit takeover", async t => {
  const api = await fixture(t, controlledRuntime().runtime);
  const request = (path: string, method = "GET", body?: unknown, credential?: string) => fetch(api.base + path, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(credential ? { [CLIENT_SESSION_HEADER]: credential } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (const [path, method, body] of [
    ["/info", "GET"], ["/model-settings", "GET"], ["/providers", "POST", {}],
    ["/conversations", "POST", {}], [`/runs/${randomUUID()}`, "GET"], [`/runs/${randomUUID()}/cancel`, "POST", {}],
  ] as const) assert.equal((await request(path, method, body)).status, 410);
  const attemptId = randomUUID();
  const occupied = ClientSessionResultSchema.parse(await (await request("/client-session", "POST", { attemptId })).json());
  assert.equal(occupied.status, "occupied");
  if (occupied.status !== "occupied") return;
  const responses = await Promise.all([attemptId, randomUUID()].map(id => request("/client-session", "POST", { attemptId: id, replaceOccupancyId: occupied.occupancyId })));
  const results = await Promise.all(responses.map(async response => ClientSessionResultSchema.parse(await response.json())));
  assert.equal(results.filter(result => result.status === "connected").length, 1);
  assert.equal(results.filter(result => result.status === "occupied").length, 1);
  assert.equal((await api.request("/info")).status, 410);
  const winner = results.find(result => result.status === "connected"); assert.ok(winner && winner.status === "connected");
  assert.equal((await request("/info", "GET", undefined, winner.credential)).status, 200);
  assert.equal((await request("/client-session", "DELETE", undefined, api.credential)).status, 410);
  assert.equal((await request("/info", "GET", undefined, winner.credential)).status, 200);
});

test("takeover rejects the old pending JSON request without cancelling its task, and the new owner can read the result", async t => {
  const controlled = controlledRuntime(); const api = await fixture(t, controlled.runtime);
  const conversation = await api.create(); const run = await api.submit(conversation.id);
  const current = api.service.run(run.id);
  const subscribed = Promise.withResolvers<void>();
  const original = api.service.subscribe.bind(api.service);
  api.service.subscribe = (id, listener) => { const release = original(id, listener); subscribed.resolve(); return release; };
  const pending = api.request(`/runs/${run.id}?after=${current.updatedAt}`);
  await subscribed.promise;
  const acquire = async (replaceOccupancyId?: string) => ClientSessionResultSchema.parse(await (await fetch(api.base + "/client-session", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ attemptId, ...(replaceOccupancyId ? { replaceOccupancyId } : {}) }),
  })).json());
  const attemptId = randomUUID(); const occupied = await acquire(); assert.equal(occupied.status, "occupied");
  if (occupied.status !== "occupied") return;
  const connected = await acquire(occupied.occupancyId); assert.equal(connected.status, "connected");
  if (connected.status !== "connected") return;
  assert.equal((await pending).status, 410);
  assert.equal(controlled.cancellations(), 0);
  assert.equal((await api.request(`/runs/${run.id}/cancel`, {})).status, 410);
  controlled.gate.resolve();
  for (let index = 0; index < 100 && api.service.run(run.id).status === "running"; index++) await delay(10);
  const response = await fetch(api.base + `/runs/${run.id}`, { headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: connected.credential } });
  assert.equal(RunSchema.parse(await response.json()).status, "completed");
  assert.equal(controlled.cancellations(), 0);
});

test("an expired session cannot be revived by heartbeat or requests, and expiry does not cancel a task", async t => {
  let now = 0; const sessions = new ClientSessions(() => now);
  const controlled = controlledRuntime(); const api = await fixture(t, controlled.runtime, new SqliteChatStore(":memory:"), sessions);
  const conversation = await api.create(); const run = await api.submit(conversation.id);
  now = 30_000;
  assert.equal((await api.request("/client-session/heartbeat", {})).status, 410);
  assert.equal((await api.request("/conversations", {})).status, 410);
  assert.equal(api.service.run(run.id).status, "running");
  assert.equal(controlled.cancellations(), 0);
  controlled.gate.resolve();
});


test("an old request still uploading its body is rejected after takeover before any task is accepted", async t => {
  const controlled = controlledRuntime(); const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const result = Promise.withResolvers<number>();
  const request = httpRequest(api.base + `/conversations/${conversation.id}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: api.credential, "Content-Type": "application/json" },
  }, response => { response.resume(); response.once("end", () => result.resolve(response.statusCode ?? 0)); });
  request.on("error", result.reject); t.after(() => request.destroy());
  request.write(JSON.stringify(input()).slice(0, -1));
  await delay(10);
  const attemptId = randomUUID(); const occupied = api.sessions.acquire({ attemptId });
  assert.equal(occupied.status, "occupied"); if (occupied.status !== "occupied") return;
  assert.equal(api.sessions.acquire({ attemptId, replaceOccupancyId: occupied.occupancyId }).status, "connected");
  request.end("}");
  assert.equal(await result.promise, 410);
  assert.equal(controlled.requests.length, 0);
  assert.equal(api.service.conversation(conversation.id).messages.length, 0);
});

test("all JSON reads hide drafts and a waiting request publishes a complete model message before the task ends", async t => {
  const draftReady = Promise.withResolvers<void>();
  const releaseMessage = Promise.withResolvers<void>();
  const releaseTask = Promise.withResolvers<void>();
  t.after(() => { releaseMessage.resolve(); releaseTask.resolve(); });
  const runtime: AgentRuntime = { async *run(request) {
    yield { type: "message-start", turn: 1, createdAt: Date.now() };
    yield { type: "text-delta", turn: 1, index: 0, text: "draft-only-fragment" };
    draftReady.resolve();
    await releaseMessage.promise;
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "complete model message" }] };
    yield { type: "assistant-message", turn: 1, message };
    await releaseTask.promise;
    yield { type: "done", result: { status: "completed", turns: 1, messages: [...request.messages, message] } };
  } };
  const api = await fixture(t, runtime);
  const conversation = await api.create();
  const body = input();
  const run = await api.submit(conversation.id, body);
  await draftReady.promise;
  for (const [path, payload] of [
    [`/runs/${run.id}`, undefined],
    [`/conversations/${conversation.id}`, undefined],
    [`/conversations/${conversation.id}/messages`, body],
  ] as const) {
    const response = await api.request(path, payload);
    assert.equal(response.ok, true);
    assert.doesNotMatch(await response.text(), /draft-only-fragment|pendingContent/);
  }
  const current = api.service.run(run.id);
  const subscribed = Promise.withResolvers<void>();
  const original = api.service.subscribe.bind(api.service);
  api.service.subscribe = (id, listener) => { const release = original(id, listener); subscribed.resolve(); return release; };
  const next = api.request(`/runs/${run.id}?after=${current.updatedAt}`);
  await subscribed.promise;
  releaseMessage.resolve();
  const response = await next;
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  const published = RunSchema.parse(await response.json());
  assert.equal(published.status, "running");
  assert.equal(runText(published), "complete model message");
  assert.ok(published.updatedAt > current.updatedAt);
  releaseTask.resolve();
  const final = await api.wait(run.id, "completed");
  assert.deepEqual(final.content, published.content);
});
