import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { _electron } from "playwright";
import { API_VERSION } from "../../src/api/contracts.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { FileCompressionSettingsStore, openSqliteStorage } from "../../src/storage/index.ts";
import { ProviderRegistry } from "../../src/provider/index.ts";
import { memoryModelConfiguration, configureChat } from "../backend/model-fixture.ts";
import { mockContext } from "../backend/context-fixture.ts";
import type { AgentRuntime } from "../../src/runtime/index.ts";

test("two desktops explicitly take over, clean disconnected views, reconnect through setup, and preserve backend work", { timeout: 90_000 }, async t => {
  const directory = resolve("tmp/client-session-e2e", randomUUID()); await mkdir(directory, { recursive: true });
  const gate = Promise.withResolvers<void>(); let cancellations = 0;
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: "openai-chat", listModels: async () => [{ id: "test-model", name: "Test" }],
    complete: async () => { throw new Error("Unused"); }, stream: async function* () { throw new Error("Unused"); },
  }) }]);
  const { models } = await memoryModelConfiguration(registry); await configureChat(models);
  const runtime: AgentRuntime = { async *run(request, services) {
    const progress = { role: "assistant" as const, content: [{ type: "text" as const, text: "仍在后端执行" }] };
    yield { type: "message-start", turn: 1, createdAt: Date.now() };
    yield { type: "assistant-message", turn: 1, message: progress };
    await new Promise<void>(resolve => {
      const done = () => { services.signal?.removeEventListener("abort", aborted); resolve(); };
      const aborted = () => { cancellations++; done(); };
      services.signal?.addEventListener("abort", aborted, { once: true }); void gate.promise.then(done);
    });
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "后台任务已完成" }] };
    yield { type: "assistant-message", message, turn: 2 };
    yield { type: "done", result: { status: "completed", turns: 2, messages: [...request.messages, progress, message] } };
  } };
  const storage = openSqliteStorage(":memory:");
  const context = await mockContext(storage.contextCatalog);
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const token = randomUUID() + randomUUID();
  const compressionSettings = new FileCompressionSettingsStore(resolve(directory, "compression-settings.json"));
  const server = createBackendServer({ token, service, persistentChat, models, context, compressionSettings });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  t.after(async () => { gate.resolve(); await Promise.all([service.stop(), persistentChat.stop()]); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); storage.close(); });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const launch = async (name: string) => {
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, { ALICE_DESKTOP_DATA_DIR: resolve(directory, name), ALICE_E2E_URL: baseUrl });
    const app = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env });
    t.after(() => app.close());
    const page = await app.firstWindow(); const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.getByTestId("access-token").fill(token); await page.getByTestId("connect").click();
    return { app, page, errors };
  };
  const first = await launch("first"); await first.page.getByTestId("workspace").waitFor({ state: "visible" });
  await first.page.getByTestId("message-input").fill("在后台完成工作"); await first.page.getByTestId("send").click();
  await first.page.getByTestId("messages").getByText("仍在后端执行", { exact: true }).waitFor();
  // Replacing our own connection through a different URL can invalidate its task queries
  // before the takeover HTTP response. This must complete the switch cleanly.
  await first.page.getByTestId("open-settings").click();
  await first.page.getByTestId("backend-url").fill(`http://localhost:${address.port}`);
  await first.page.getByTestId("access-token").fill(token); await first.page.getByTestId("connect").click();
  await first.page.getByTestId("occupied-dialog").waitFor({ state: "visible" });
  await first.page.getByTestId("takeover").click(); await first.page.getByTestId("settings-dialog").waitFor({ state: "hidden" });
  assert.ok(!await first.page.getByTestId("disconnected-dialog").isVisible());
  await first.page.getByTestId("messages").getByText("仍在后端执行", { exact: true }).waitFor();
  const second = await launch("second"); await second.page.getByTestId("occupied-dialog").waitFor({ state: "visible" });
  assert.ok(!await second.page.getByTestId("workspace").isVisible());
  await second.page.getByTestId("cancel-connect").click(); await second.page.getByTestId("occupied-dialog").waitFor({ state: "hidden" });
  assert.ok(await first.page.getByTestId("workspace").isVisible());
  await second.page.getByTestId("connect").click(); await second.page.getByTestId("occupied-dialog").waitFor({ state: "visible" });
  await second.page.getByTestId("takeover").click(); await second.page.getByTestId("workspace").waitFor({ state: "visible" });
  await first.page.getByTestId("disconnected-dialog").waitFor({ state: "visible" });
  assert.ok(!await first.page.getByTestId("workspace").isVisible());
  assert.equal(await first.page.getByTestId("messages").getByText("仍在后端执行", { exact: true }).count(), 0);
  assert.equal(await first.page.getByTestId("conversation-list").locator("button").count(), 0);
  assert.equal(cancellations, 0);
  await second.page.getByTestId("messages").getByText("仍在后端执行", { exact: true }).waitFor();
  await first.page.getByTestId("reconnect").click(); await first.page.getByTestId("occupied-dialog").waitFor({ state: "visible" });
  await first.page.getByTestId("cancel-connect").click();
  assert.ok(await first.page.getByTestId("connection-dialog").isVisible());
  gate.resolve(); await second.page.getByTestId("messages").getByText("后台任务已完成", { exact: true }).waitFor();
  await second.app.close();
  await first.page.getByTestId("connect").click(); await first.page.getByTestId("workspace").waitFor({ state: "visible" });
  await first.page.getByTestId("messages").getByText("后台任务已完成", { exact: true }).waitFor();
  assert.equal(cancellations, 0);
  assert.deepEqual(first.errors, []); assert.deepEqual(second.errors, []);
  await first.page.screenshot({ path: resolve(directory, "reconnected.png") });
});


test("an idle desktop uses its negotiated 20s timeout, clears its view, and reconnects only on user action", { timeout: 60_000 }, async t => {
  const directory = resolve("tmp/client-timeout-e2e", randomUUID()); await mkdir(directory, { recursive: true });
  const id = randomUUID(); const runId = "1"; let blockHeartbeat = false; let heartbeats = 0; let acquisitions = 0;
  const conversation = { id, title: "断开前的会话", createdAt: 0, updatedAt: 0 };
  const apiPath = `/api/v${API_VERSION}`;
  const server = createServer((request, response) => {
    request.resume(); response.setHeader("content-type", "application/json");
    const path = request.url;
    if (path === `${apiPath}/client-session` && request.method === "POST") {
      acquisitions++; response.end(JSON.stringify({ status: "connected", credential: "f".repeat(64), timeoutSeconds: 20 }));
    } else if (path === `${apiPath}/client-session/heartbeat`) {
      heartbeats++; if (blockHeartbeat) response.statusCode = 503;
      response.end(JSON.stringify(blockHeartbeat ? { error: { code: "unavailable", message: "Temporary failure" } } : {}));
    } else if (request.method === "DELETE") response.end("{}");
    else if (path === `${apiPath}/info`) response.end(JSON.stringify({ version: API_VERSION, chatPolicy: null, persistentChatPolicy: null, tools: [] }));
    else if (path === `${apiPath}/compression-settings`) response.end(JSON.stringify({ thresholdTokens: 128000 }));
    else if (path === `${apiPath}/conversations`) response.end(JSON.stringify([conversation]));
    else if (path === `${apiPath}/conversations/${id}`) response.end(JSON.stringify({ conversation, messages: [{ id: randomUUID(), role: "user", text: "断开后必须清理的消息", createdAt: 0, runId }], runs: [] }));
    else { response.statusCode = 404; response.end("{}"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, { ALICE_DESKTOP_DATA_DIR: directory, ALICE_E2E_URL: `http://127.0.0.1:${address.port}` });
  const app = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env }); t.after(() => app.close());
  const page = await app.firstWindow(); const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.getByTestId("access-token").fill("test-access-token-for-timeout"); await page.getByTestId("connect").click();
  await page.getByTestId("messages").getByText("断开后必须清理的消息", { exact: true }).waitFor();
  await page.getByTestId("message-input").fill("未发送的草稿");
  blockHeartbeat = true; const start = performance.now();
  await page.getByTestId("disconnected-dialog").waitFor({ state: "visible", timeout: 25_000 });
  assert.ok(performance.now() - start >= 15_000, "temporary heartbeat failures must not disconnect early");
  assert.ok(heartbeats >= 1); assert.equal(acquisitions, 1);
  assert.ok(!await page.getByTestId("workspace").isVisible());
  assert.equal(await page.getByTestId("messages").getByText("断开后必须清理的消息", { exact: true }).count(), 0);
  assert.equal(await page.getByTestId("message-input").inputValue(), "");
  blockHeartbeat = false;
  await page.getByTestId("reconnect").click(); await page.getByTestId("workspace").waitFor({ state: "visible" });
  await page.getByTestId("messages").getByText("断开后必须清理的消息", { exact: true }).waitFor();
  assert.equal(acquisitions, 2); assert.deepEqual(errors, []);
});
