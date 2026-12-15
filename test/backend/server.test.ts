import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { API_VERSION, CLIENT_SESSION_HEADER, ClientSessionResultSchema, ContextPreviewSchema, MAX_MESSAGE_TEXT_BYTES } from "../../src/api/contracts.ts";
import {
  ScheduledTaskPlanPageSchema, ScheduledTaskPlanSchema, ScheduledTaskRunPageSchema, ScheduledTaskSummarySchema,
  ScheduledTaskUpcomingSchema, type ScheduledTaskPlanInput,
} from "../../src/api/scheduled-tasks.ts";
import { ClientSessions } from "../../src/backend/client-sessions.ts";
import { scheduledChatAdapter } from "../../src/backend/scheduled-chat.ts";
import { createBackendServer } from "../../src/backend/server.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { openSqliteStorage } from "../../src/storage/index.ts";
import { ProviderRegistry, type AssistantMessage, type LlmProvider, type ProviderMessage } from "../../src/provider/index.ts";
import type { AgentRuntime, RuntimeRequest, RuntimeServices } from "../../src/runtime/index.ts";
import { ScheduledTaskService } from "../../src/scheduled-tasks/index.ts";
import { ConversationSchema, ExecutionSnapshotSchema, PersistentChatDetailSchema, RunSchema, type ExecutionSnapshot, type RunSnapshot } from "../../src/api/contracts.ts";

import { mockContext } from "./context-fixture.ts";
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

test("empty text and reasoning deltas do not count as first output", async t => {
  const runtime: AgentRuntime = { async *run() {
    yield { type: "text-delta", turn: 1, index: 0, text: "" };
    yield { type: "reasoning-delta", turn: 1, index: 1, text: "" };
    const message: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "", signature: "ZA==" }] };
    yield { type: "assistant-message", turn: 1, message };
    yield { type: "done", result: { status: "completed", turns: 1, messages: [message] } };
  } };
  const api = await fixture(t, runtime);
  const run = await api.submit((await api.create()).id);
  assert.equal((await api.wait(run.id, "completed")).firstOutputAt, undefined);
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

function controlledRuntime(afterCancel?: Promise<void>) {
  const gate = Promise.withResolvers<void>();
  const requests: RuntimeRequest[] = [];
  let cancellations = 0;
  const runtime: AgentRuntime = {
    async *run(request, services) {
      const messages = await services.prepareContext?.(request.messages, services.signal ?? new AbortController().signal) ?? request.messages;
      requests.push(structuredClone({ ...request, messages }));
      yield { type: "text-delta", text: "回复", index: 0, turn: 1 };
      await new Promise<void>(resolve => {
        const done = () => { services.signal?.removeEventListener("abort", aborted); resolve(); };
        const aborted = () => { cancellations++; done(); };
        if (services.signal?.aborted) aborted();
        else { services.signal?.addEventListener("abort", aborted, { once: true }); void gate.promise.then(done); }
      });
      if (services.signal?.aborted && afterCancel) await afterCancel;
      const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "回复" }] };
      yield { type: "assistant-message", message, turn: 1 };
      yield { type: "done", result: { status: services.signal?.aborted ? "cancelled" : "completed", turns: 1, messages: [...request.messages, message] } };
    },
  };
  return { runtime, gate, requests, cancellations: () => cancellations };
}

async function fixture(t: TestContext, runtime: AgentRuntime, storage = openSqliteStorage(":memory:"), sessions = new ClientSessions()) {
  const providers = mockProviders();
  const { models } = await memoryModelConfiguration(providers);
  const { provider, policy } = await configureChat(models);
  const context = await mockContext(storage.contextCatalog);
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const scheduledTasks = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(service, persistentChat) });
  const server = createBackendServer({ token, service, persistentChat, models, context, sessions, scheduledTasks });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const base = `http://127.0.0.1:${address.port}/api/v${API_VERSION}`;
  t.after(async () => {
    await Promise.all([service.stop(), persistentChat.stop(), scheduledTasks.stop()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    storage.close();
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
  return { request, create, submit, wait, service, store: storage.chat, models, provider, policy, base, credential, sessions };
}

test("API requires bearer authentication, reports version and validates requests", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  assert.equal((await api.request("/info", undefined, "wrong-token")).status, 401);
  const info = await (await api.request("/info")).json();
  assert.equal(info.version, API_VERSION);
  assert.deepEqual(info.chatPolicy, { id: api.policy.id, name: "Test policy" });
  assert.equal(info.persistentChatPolicy, null);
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

test("chat submissions, previews and LLM plans share the UTF-8 input limit", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  await api.models.setUsage("persistent-chat", { primaryPolicyId: api.policy.id });
  controlled.gate.resolve();

  const conversation = await api.create();
  const chineseText = "长文".repeat(20_000);
  const text = chineseText + "\x01".repeat(MAX_MESSAGE_TEXT_BYTES - Buffer.byteLength(chineseText));
  const overLimit = text + "字";
  const preview = await api.request("/context/preview", { usage: "session-chat", items: {}, userMessage: text });
  assert.equal(preview.status, 200);
  assert.ok(ContextPreviewSchema.parse(await preview.json()).userMessage === text);
  assert.equal((await api.request("/context/preview", { usage: "session-chat", items: {}, userMessage: overLimit })).status, 400);

  for (const path of [`/conversations/${conversation.id}/messages`, "/persistent-chat/messages"]) {
    assert.equal((await api.request(path, { ...input(), text: overLimit })).status, 400);
    const submitted = await api.request(path, { ...input(), text: `\n${text}\n` });
    assert.equal(submitted.status, 202);
    await submitted.json();
  }
  assert.equal(controlled.requests.length, 2);
  for (const request of controlled.requests) {
    const last = request.messages.at(-1);
    assert.ok(last?.role === "user" && last.content === text);
  }

  const plan = {
    name: "长指令", schedule: { kind: "once", at: Date.now() + 60_000, timezone: "Asia/Shanghai" },
    action: { kind: "llm", text, target: { kind: "persistent-chat" } },
  } satisfies ScheduledTaskPlanInput;
  assert.equal((await api.request("/scheduled-tasks/plans", { ...plan, action: { ...plan.action, text: overLimit } })).status, 400);
  const saved = await api.request("/scheduled-tasks/plans", plan);
  assert.equal(saved.status, 201);
  const created = ScheduledTaskPlanSchema.parse(await saved.json());
  const stored = ScheduledTaskPlanPageSchema.parse(await (await api.request("/scheduled-tasks/plans")).json());
  assert.equal(stored.total, 1);
  assert.equal(stored.items[0]?.id, created.id);
  assert.ok(stored.items[0]?.action.kind === "llm" && stored.items[0].action.text === text);
});

test("scheduled task routes enforce the client lease, validate plan updates and filter persisted state", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const endpoint = "/scheduled-tasks";
  const request = (path: string, method = "GET", body?: unknown, credential: string | null = api.credential) =>
    fetch(api.base + endpoint + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`, ...(credential && { [CLIENT_SESSION_HEADER]: credential }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const conversation = await api.create();
  const planInput = {
    name: "早间汇总",
    schedule: { kind: "once", at: Date.now() + 86_400_000, timezone: "Asia/Shanghai" },
    action: { kind: "llm", text: "整理早报", target: { kind: "existing-session", sessionId: conversation.id } },
  } satisfies ScheduledTaskPlanInput;
  const plans = async (query = "", credential = api.credential) => {
    const response = await request(`/plans${query}`, "GET", undefined, credential);
    assert.equal(response.status, 200);
    return ScheduledTaskPlanPageSchema.parse(await response.json());
  };

  assert.equal((await api.request(`${endpoint}/plans`, planInput, "wrong-token")).status, 401);
  const missingSession = await request("/plans", "POST", planInput, null);
  assert.equal(missingSession.status, 410);
  assert.equal((await missingSession.json()).error.code, "client-session-invalid");
  assert.equal((await plans()).total, 0);

  const createdResponse = await request("/plans", "POST", planInput);
  assert.equal(createdResponse.status, 201);
  const created = ScheduledTaskPlanSchema.parse(await createdResponse.json());
  assert.equal(created.status, "enabled");
  assert.equal(created.nextRunAt, planInput.schedule.at);
  assert.deepEqual(created.action, planInput.action);

  const edit = {
    ...planInput, name: "每日上午汇总",
    schedule: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    action: { ...planInput.action, text: "整理材料".repeat(12_000) },
  } satisfies ScheduledTaskPlanInput;
  const editedResponse = await request(`/plans/${created.id}`, "PUT", edit);
  assert.equal(editedResponse.status, 200);
  const edited = ScheduledTaskPlanSchema.parse(await editedResponse.json());
  assert.equal(edited.id, created.id);
  assert.equal(edited.createdAt, created.createdAt);
  assert.equal(edited.name, edit.name);
  assert.deepEqual(edited.schedule, edit.schedule);
  assert.deepEqual(edited.action, edit.action);
  assert.ok(edited.nextRunAt !== null && edited.nextRunAt > edited.updatedAt);
  assert.equal(new Date(edited.nextRunAt).getUTCHours(), 1);

  for (const [method, path, body, code] of [
    ["POST", "/plans", { ...planInput, unexpected: true }, "invalid-request"],
    ["POST", "/plans", { ...planInput, schedule: { ...planInput.schedule, timezone: "Invalid/Timezone" } }, "schedule-timezone"],
    ["POST", "/plans", { ...planInput, action: { ...planInput.action, target: { kind: "existing-session", sessionId: randomUUID() } } }, "scheduled-session-not-found"],
    ["PUT", `/plans/${created.id}`, { ...edit, schedule: { ...edit.schedule, expression: "invalid cron" } }, "schedule-expression"],
    ["PUT", `/plans/${created.id}/status`, { enabled: "false" }, "invalid-request"],
    ["POST", "/runs/ack", { ids: ["invalid-id"] }, "invalid-request"],
    ["GET", "/plans?page=0", undefined, "invalid-request"],
  ] as const) {
    const response = await request(path, method, body);
    assert.equal(response.status, 400, `${method} ${path}`);
    assert.equal((await response.json()).error.code, code);
  }
  assert.deepEqual((await plans()).items, [edited]);

  const script = { ...planInput, name: "纯脚本", action: { kind: "script", path: resolve("tmp", "unused-script.sh") } } satisfies ScheduledTaskPlanInput;
  const scriptResponse = await request("/plans", "POST", script);
  assert.equal(scriptResponse.status, 201);
  const scriptPlan = ScheduledTaskPlanSchema.parse(await scriptResponse.json());
  const pausedResponse = await request(`/plans/${created.id}/status`, "PUT", { enabled: false });
  assert.equal(pausedResponse.status, 200);
  const paused = ScheduledTaskPlanSchema.parse(await pausedResponse.json());
  assert.equal(paused.status, "paused");
  assert.equal(paused.nextRunAt, null);
  assert.deepEqual((await plans("?status=paused&executorKind=llm&scheduleKind=cron")).items, [paused]);
  assert.deepEqual((await plans("?status=enabled&executorKind=script&scheduleKind=once")).items, [scriptPlan]);
  assert.equal((await plans("?status=enabled&executorKind=llm")).total, 0);
  const upcoming = ScheduledTaskUpcomingSchema.parse(await (await request("/upcoming")).json());
  assert.deepEqual(upcoming.plans, [scriptPlan]);
  assert.equal(ScheduledTaskRunPageSchema.parse(await (await request("/runs?unreadOnly=true")).json()).total, 0);
  assert.deepEqual(ScheduledTaskSummarySchema.parse(await (await request("/summary")).json()), { hasUnreadFailures: false, chatRevision: 0 });

  api.sessions.release(api.credential);
  assert.equal((await request(`/plans/${created.id}/status`, "PUT", { enabled: true })).status, 410);
  const replacement = api.sessions.acquire({ attemptId: randomUUID() });
  assert.equal(replacement.status, "connected");
  assert.deepEqual((await plans("?status=paused", replacement.credential)).items, [paused]);
  assert.equal(controlled.requests.length, 0);
});

test("the previous API version cannot acquire, renew or use a client session", async t => {
  let now = 0;
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime, openSqliteStorage(":memory:"), new ClientSessions(() => now));
  const oldBase = new URL(`/api/v${API_VERSION - 1}`, api.base).toString();
  const attemptId = randomUUID();
  const occupied = api.sessions.acquire({ attemptId });
  assert.equal(occupied.status, "occupied");
  if (occupied.status !== "occupied") throw new Error("Expected an occupied session");
  const headers = { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: api.credential, "Content-Type": "application/json" };
  now = 20_000;
  for (const [path, body] of [
    ["/client-session", { attemptId, replaceOccupancyId: occupied.occupancyId }],
    ["/client-session/heartbeat", {}],
    ["/conversations", {}],
    ["/persistent-chat/messages", input()],
  ] as const) {
    const response = await fetch(oldBase + path, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).error.code, "version-mismatch");
  }
  assert.equal((await api.request("/info")).status, 200);
  assert.deepEqual(api.service.listConversations(), []);
  assert.equal(controlled.requests.length, 0);
  now = 30_000;
  const expired = await api.request("/info");
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).error.code, "client-session-invalid");
});

test("oversized request bodies return a bounded API error without starting a task", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const standard = await api.request("/conversations", { extra: "a".repeat(128 * 1024) });
  assert.equal(standard.status, 413);
  const message = await api.request(`/conversations/${conversation.id}/messages`, { ...input(), text: "a".repeat(2 * 1024 * 1024) });
  assert.equal(message.status, 413);
  assert.equal((await message.json()).error.code, "body-too-large");
  assert.equal(controlled.requests.length, 0);
});

test("session submissions are idempotent and each conversation has an independent task and context", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const other = await api.create();
  const body = { ...input(), text: "first session" };
  const first = await api.submit(conversation.id, body);
  const retry = await api.submit(conversation.id, body);
  assert.equal(retry.id, first.id);
  assert.equal(controlled.requests.length, 1);
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, { ...body, text: "changed" })).status, 409);
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, input())).status, 409);
  const otherRun = await api.submit(other.id, { ...body, text: "other session" });
  assert.notEqual(otherRun.id, first.id);
  assert.equal(controlled.requests.length, 2);
  controlled.gate.resolve();
  await Promise.all([api.wait(first.id, "completed"), api.wait(otherRun.id, "completed")]);
  const detail = api.service.conversation(conversation.id);
  assert.equal(detail.messages.filter(message => message.role === "user").length, 1);
  assert.equal(detail.messages.filter(message => message.role === "assistant").length, 1);
  const second = await api.submit(conversation.id, { ...input(), text: "first session follow-up" });
  await api.wait(second.id, "completed");
  const otherNext = await api.submit(other.id, { ...input(), text: "other session follow-up" });
  await api.wait(otherNext.id, "completed");
  assert.equal(controlled.requests.length, 4);
  for (const [index, priorText, followUp] of [
    [2, "first session", "first session follow-up"],
    [3, "other session", "other session follow-up"],
  ] as const) {
    const messages = controlled.requests[index]?.messages;
    assert.ok(messages);
    assert.deepEqual(messages.map(message => message.role), ["system", "user", "assistant", "user"]);
    assert.deepEqual(messages.flatMap(message => message.role === "user" ? [message.content] : []), [priorText, followUp]);
  }
});

test("persistent chat uses its own policy and keeps its requests, tasks and context separate", { timeout: 5_000 }, async t => {
  const cancelled = Promise.withResolvers<void>();
  t.after(() => cancelled.resolve());
  const controlled = controlledRuntime(cancelled.promise);
  const api = await fixture(t, controlled.runtime);
  const chat = "/persistent-chat";
  const body = { ...input(), text: "persistent first" };
  const detail = async () => PersistentChatDetailSchema.parse(await (await api.request(chat)).json());
  assert.deepEqual(await detail(), { entries: [] });
  assert.equal((await api.request(chat + "/messages", { ...body, text: "" })).status, 400);
  assert.equal((await api.request(chat + "/messages", body)).status, 400, "a regular chat assignment does not enable the persistent chat");
  assert.equal(controlled.requests.length, 0);

  const persistentPolicy = await api.models.savePolicy({ name: "Persistent chat", providerId: api.provider.id, model: api.policy.model, parameters: { maxOutputTokens: 64 } });
  await api.models.setUsage("persistent-chat", { primaryPolicyId: persistentPolicy.id });
  const submit = async (message: typeof body) => {
    const response = await api.request(chat + "/messages", message);
    assert.equal(response.status, 202);
    const data = await response.json();
    assert.equal(Object.hasOwn(data, "conversationId"), false);
    return ExecutionSnapshotSchema.parse(data);
  };
  const wait = async (run: ExecutionSnapshot) => {
    while (run.status === "running" || run.status === "cancelling") {
      run = ExecutionSnapshotSchema.parse(await (await api.request(`${chat}/runs/${run.id}?after=${run.updatedAt}`)).json());
    }
    return run;
  };
  const first = await submit(body);
  assert.match(first.id, /^[1-9]\d*$/);
  assert.equal(first.policy?.id, persistentPolicy.id);
  assert.equal((await submit(body)).id, first.id);
  assert.equal((await api.request(chat + "/messages", { ...body, text: "changed" })).status, 409);
  assert.equal((await api.request(chat + "/messages", input())).status, 409);
  assert.deepEqual((await detail()).entries[0]?.run.content, []);
  assert.deepEqual(api.service.listConversations(), []);

  const regular = await api.create();
  const ordinaryRun = await api.submit(regular.id, { ...body, text: "ordinary first" });
  assert.equal(ordinaryRun.policy?.id, api.policy.id);
  assert.equal(ordinaryRun.id, first.id, "the independent event tables can use the same numeric run ID");
  const storedOrdinary = RunSchema.parse(await (await api.request(`/runs/${first.id}`)).json());
  const storedPersistent = ExecutionSnapshotSchema.parse(await (await api.request(`${chat}/runs/${ordinaryRun.id}`)).json());
  assert.equal(storedOrdinary.conversationId, regular.id);
  assert.equal(storedOrdinary.policy?.id, api.policy.id);
  assert.equal(storedPersistent.policy?.id, persistentPolicy.id);
  const cancel = await api.request(`${chat}/runs/${first.id}/cancel`, {});
  assert.equal(cancel.status, 200);
  const stopping = ExecutionSnapshotSchema.parse(await cancel.json());
  assert.equal(stopping.status, "cancelling");
  assert.ok(stopping.updatedAt > first.updatedAt);
  assert.equal((await detail()).entries[0]?.run.status, "cancelling");
  assert.equal((await api.request(chat + "/messages", input())).status, 409);
  const terminal = wait(stopping);
  cancelled.resolve();
  assert.equal((await terminal).status, "cancelled");
  assert.equal(api.service.run(ordinaryRun.id).status, "running");

  controlled.gate.resolve();
  await api.wait(ordinaryRun.id, "completed");
  const second = await submit({ ...input(), text: "persistent second" });
  assert.equal((await wait(second)).status, "completed");
  const third = await submit({ ...input(), text: "persistent third" });
  assert.equal((await wait(third)).status, "completed");
  assert.deepEqual((await detail()).entries.map(entry => entry.text), [body.text, "persistent second", "persistent third"]);
  assert.deepEqual(controlled.requests[2]?.messages.map(message => message.role), ["system", "user"]);
  const followed = controlled.requests[3];
  assert.equal(followed?.maxOutputTokens, 64);
  assert.deepEqual(followed?.messages.map(message => message.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(followed?.messages.flatMap(message => message.role === "user" ? [message.content] : []), ["persistent second", "persistent third"]);
});

test("chat resolves its policy on the backend and freezes parameters across edits and idempotent retries", async t => {
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime);
  await api.models.savePolicy({ name: "First", providerId: api.provider.id, model: "test-model", parameters: { maxOutputTokens: 50, verbosity: "high" } }, api.policy.id);
  const conversation = await api.create();
  const body = input();
  const first = await api.submit(conversation.id, body);
  await api.models.savePolicy({ name: "Edited", providerId: api.provider.id, model: "test-model", parameters: { verbosity: "low" } }, api.policy.id);
  const retry = await api.submit(conversation.id, body);
  assert.equal(retry.id, first.id);
  assert.equal(retry.policy?.name, "First");
  assert.deepEqual(retry.policy?.parameters, { maxOutputTokens: 50, verbosity: "high" });
  controlled.gate.resolve(); await api.wait(first.id, "completed");
  const second = await api.submit(conversation.id); await api.wait(second.id, "completed");
  assert.equal(second.policy?.name, "Edited");
  assert.deepEqual(second.policy?.parameters, { verbosity: "low" });
  assert.equal(controlled.requests[0]?.verbosity, "high");
  assert.equal(controlled.requests[1]?.verbosity, "low");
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
  await assert.rejects(() => models.savePolicy({ name: "Changed", providerId: provider.id, model: "test-model", parameters: { maxOutputTokens: 64 } }, policy.id), /disk full/);
  await assert.rejects(() => models.setUsage("chat", { primaryPolicyId: unused.id }), /disk full/);
  await assert.rejects(() => models.setUsage("persistent-chat", { primaryPolicyId: unused.id }), /disk full/);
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
  const original = api.service.waitForUpdate.bind(api.service);
  api.service.waitForUpdate = (...args) => {
    const waiting = original(...args);
    subscribed.resolve();
    return waiting.finally(() => { released.resolve(); });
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
  const cancelled = Promise.withResolvers<void>();
  t.after(() => cancelled.resolve());
  const controlled = controlledRuntime(cancelled.promise);
  const api = await fixture(t, controlled.runtime);
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  const response = await api.request(`/runs/${run.id}/cancel`, {});
  assert.equal(response.status, 200);
  const stopping = RunSchema.parse(await response.json());
  assert.equal(stopping.status, "cancelling");
  assert.ok(stopping.updatedAt > run.updatedAt);
  assert.equal(api.service.conversation(conversation.id).runs[0]?.status, "cancelling");
  assert.equal((await api.request(`/conversations/${conversation.id}/messages`, input())).status, 409);
  cancelled.resolve();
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
  const storage = openSqliteStorage(path);
  const store = storage.chat;
  const conversation = store.createConversation();
  const submitted = input();
  const now = Date.now();
  const run = store.startRun({
    conversationId: conversation.id, requestId: submitted.requestId, providerId: "mock", model: "test-model",
    status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
  }, submitted);
  const beforeCrash = { type: "text" as const, turn: 1, index: 0, text: "before crash" };
  const crashTool = {
    type: "tool" as const, callId: "call-a", name: "read_clock", arguments: "{}", status: "running" as const, registeredAt: now + 2,
  };
  const interruptedCall = { turn: 1, toolCallId: crashTool.callId, name: crashTool.name };
  const assistantEvent: { type: "assistant-message"; turn: number; message: AssistantMessage } = {
    type: "assistant-message", turn: 1, message: { role: "assistant", content: [
      { type: "text", text: beforeCrash.text },
      { type: "tool-call", id: crashTool.callId, name: crashTool.name, arguments: {} },
      { type: "tool-call", id: "proposal-only", name: crashTool.name, arguments: {} },
    ] },
  };
  const running = { ...run, turns: 1, updatedAt: now + 1, content: [beforeCrash], messageCreatedAt: now + 1 };
  store.updateRun(running, undefined, assistantEvent);
  store.registerTool(running, interruptedCall, crashTool.registeredAt);
  assert.throws(() => store.finishRun({ ...running, status: "completed", finishedAt: now + 3 }), /tool call without a result/i);
  assert.equal(store.run(run.id)?.status, "running");
  store.markCancelling({ ...running, status: "cancelling", updatedAt: now + 3 });
  const newPersistentRun = () => ({
    requestId: randomUUID(), providerId: run.providerId, model: run.model,
    status: "running" as const, turns: 0, content: [], createdAt: Date.now(), updatedAt: Date.now(),
  });
  const origin = { providerId: run.providerId, model: run.model, signatureScope: "vertex-project" };
  const toolSignature = "c2F2ZWQtdG9vbC1zaWduYXR1cmU=";
  const assistant: AssistantMessage = { role: "assistant", origin, content: [
    { type: "reasoning", text: "saved thinking", signature: "mock-reasoning-signature" },
    { type: "tool-call", id: "completed-a", name: "read_clock", arguments: { zone: "UTC" }, signature: toolSignature },
    { type: "text", text: "saved signed text", signature: "mock-text-signature" },
  ] };
  const emptyTextSignature = "ZW1wdHktdGV4dC1zaWduYXR1cmU=";
  const reply: AssistantMessage = { role: "assistant", origin, content: [
    { type: "text", text: "saved reply" },
    { type: "text", text: "", signature: emptyTextSignature },
  ] };
  const completed = storage.persistentChat.startRun(newPersistentRun(), "persistent completed input");
  const started = {
    type: "tool" as const, callId: "completed-a", name: "read_clock", status: "running" as const,
    arguments: '{"zone":"UTC"}', registeredAt: completed.createdAt + 1, startedAt: completed.createdAt + 2,
  };
  const savedFirstTurn = [
    { type: "reasoning" as const, turn: 1, index: 0, text: "saved thinking" },
    { type: "text" as const, turn: 1, index: 2, text: "saved signed text" },
  ];
  storage.persistentChat.updateRun({ ...completed, turns: 1, content: savedFirstTurn }, undefined, { type: "assistant-message", turn: 1, message: assistant });
  storage.persistentChat.registerTool(completed, { turn: 1, toolCallId: started.callId, name: started.name }, started.registeredAt);
  storage.persistentChat.updateRun({ ...completed, turns: 1, content: [...savedFirstTurn, started] }, { type: "started", turn: 1, tool: started });
  const finishedTool = { ...started, status: "completed" as const, output: "12:00", finishedAt: started.startedAt + 1 };
  const afterTool = [...savedFirstTurn, finishedTool];
  storage.persistentChat.updateRun({ ...completed, turns: 1, content: afterTool }, {
    type: "finished", turn: 1, callId: started.callId, name: started.name, status: finishedTool.status,
    output: finishedTool.output, finishedAt: finishedTool.finishedAt,
  });
  const finalContent = [...afterTool,
    { type: "text" as const, turn: 2, index: 0, text: "saved reply" },
    { type: "text" as const, turn: 2, index: 1, text: "" },
  ];
  storage.persistentChat.updateRun({ ...completed, turns: 2, content: finalContent }, undefined, { type: "assistant-message", turn: 2, message: reply });
  const finishedAt = completed.createdAt + 4;
  storage.persistentChat.finishRun({ ...completed, turns: 2, status: "completed", content: finalContent, finishedAt, updatedAt: finishedAt });

  const pending = storage.persistentChat.startRun(newPersistentRun(), "persistent interrupted input");
  const inFlight = { ...crashTool, registeredAt: pending.createdAt + 2, startedAt: pending.createdAt + 3 };
  const abandoned = {
    ...pending, turns: 1, content: [beforeCrash, inFlight],
    pendingContent: { insertAt: 2, parts: [{ type: "text" as const, turn: 2, index: 0, text: "persisted draft" }] },
  };
  storage.persistentChat.updateRun(abandoned, undefined, assistantEvent);
  storage.persistentChat.registerTool(abandoned, interruptedCall, inFlight.registeredAt);
  storage.persistentChat.updateRun(abandoned, { type: "started", turn: 1, tool: inFlight });
  storage.persistentChat.markCancelling({ ...abandoned, updatedAt: abandoned.updatedAt + 1, status: "cancelling" });
  assert.throws(() => storage.persistentChat.startRun(newPersistentRun(), "second active task"), /no idle state/i);
  storage.close();
  const controlled = controlledRuntime();
  const reopened = openSqliteStorage(path);
  const api = await fixture(t, controlled.runtime, reopened);
  const recovered = api.service.run(run.id);
  assert.equal(recovered.status, "interrupted");
  const recoveredTool = recovered.content.find(part => part.type === "tool");
  assert.equal(recoveredTool?.status, "unknown");
  assert.equal(recoveredTool?.startedAt, undefined);
  assert.deepEqual(recovered.content, [beforeCrash, { ...crashTool, status: "unknown" }]);
  assert.equal(controlled.requests.length, 0);
  assert.equal(api.service.conversation(conversation.id).messages.length, 2);
  assert.deepEqual(api.store.history(conversation.id), []);
  assert.deepEqual(await api.submit(conversation.id, submitted), recovered);
  const persistentPayload: unknown = await (await api.request("/persistent-chat")).json();
  assert.equal(JSON.stringify(persistentPayload).includes(toolSignature), false);
  assert.equal(JSON.stringify(persistentPayload).includes(emptyTextSignature), false);
  const persistent = PersistentChatDetailSchema.parse(persistentPayload);
  assert.equal(persistent.entries.length, 2);
  assert.equal(persistent.entries[0]?.run.status, "completed");
  const continuation: ProviderMessage[] = [
    { role: "user", content: "persistent completed input" },
    assistant,
    { role: "tool", toolCallId: started.callId, name: started.name, content: finishedTool.output, isError: false },
    reply,
  ];
  assert.deepEqual(reopened.persistentChat.history(), continuation);
  assert.equal(reopened.persistentChat.activeRun(), undefined);
  const entry = persistent.entries[1];
  assert.equal(entry?.text, "persistent interrupted input");
  assert.equal(entry?.run.status, "interrupted");
  assert.deepEqual(entry?.run.content, [
    abandoned.content[0],
    { ...abandoned.content[1], status: "unknown" },
    { ...abandoned.pendingContent.parts[0], incomplete: true },
  ]);
  const retry = await api.request("/persistent-chat/messages", { requestId: abandoned.requestId, text: entry?.text });
  assert.equal(retry.status, 202);
  assert.equal(ExecutionSnapshotSchema.parse(await retry.json()).status, "interrupted");
  assert.equal(controlled.requests.length, 0);
});

test("a second SQLite owner is rejected without interrupting the live owner's task", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/backend-owner-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = resolve(directory, "test.sqlite");
  const controlled = controlledRuntime();
  const api = await fixture(t, controlled.runtime, openSqliteStorage(path));
  const conversation = await api.create();
  const run = await api.submit(conversation.id);
  assert.throws(() => {
    const second = openSqliteStorage(path);
    try { second.chat.interruptRunning(); } finally { second.close(); }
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
    ["/compression-settings", "GET"], ["/compression-settings", "PUT", { thresholdTokens: 64000 }],
    ["/persistent-chat/request-records/latest-usage", "GET"], [`/conversations/${randomUUID()}/request-records/latest-usage`, "GET"],
    ["/conversations", "POST", {}], [`/runs/${randomUUID()}`, "GET"], [`/runs/${randomUUID()}/cancel`, "POST", {}],
    ["/persistent-chat", "GET"], ["/persistent-chat/messages", "POST", {}],
    [`/persistent-chat/runs/${randomUUID()}`, "GET"], [`/persistent-chat/runs/${randomUUID()}/cancel`, "POST", {}],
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
  const original = api.service.waitForUpdate.bind(api.service);
  api.service.waitForUpdate = (...args) => { const waiting = original(...args); subscribed.resolve(); return waiting; };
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
  const controlled = controlledRuntime(); const api = await fixture(t, controlled.runtime, openSqliteStorage(":memory:"), sessions);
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
  const original = api.service.waitForUpdate.bind(api.service);
  api.service.waitForUpdate = (...args) => { const waiting = original(...args); subscribed.resolve(); return waiting; };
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
