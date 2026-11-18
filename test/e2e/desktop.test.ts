import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright";
import { ProviderRegistry, ProviderError, type LlmProvider, type CompletionRequest, type RequestOptions, type CompletionResult, type ProviderEvent } from "../../src/provider/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { createBackendTimeTool } from "../../src/tools/index.ts";
import { SqliteChatStore } from "../../src/storage/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { memoryModelConfiguration, configureChat } from "../backend/model-fixture.ts";
import { createBackendServer } from "../../src/backend/index.ts";

// Explicit desktop test: launches a real Electron window against a real API and Pi loop.
// The model is simulated so verification has no external costs or model randomness.
test("Electron connects, chats through a Pi tool loop, cancels, and restores history", { timeout: 90_000 }, async t => {
  const temp = resolve("tmp/e2e", randomUUID());
  await mkdir(temp, { recursive: true });
  const registry = new ProviderRegistry([]);
  let calls = 0;
  const toolGate = Promise.withResolvers<void>();
  const answerGate = Promise.withResolvers<void>();
  const answerStarted = Promise.withResolvers<void>();
  const slowStarted = Promise.withResolvers<void>();
  let toolPaused = false;
  let answerPaused = false;
  t.after(() => { toolGate.resolve(); answerGate.resolve(); });
  const provider: LlmProvider = {
    id: "default", protocol: "openai-chat",
    listModels: async () => [{ id: "test-model", name: "Test model" }],
    complete: async function (request, options) {
      for await (const event of this.stream(request, options)) if (event.type === "done") return event.result;
      throw new Error("Missing result");
    },
    stream: async function* (request: CompletionRequest, options?: RequestOptions): AsyncGenerator<ProviderEvent> {
      calls++;
      yield { type: "start" };
      const last = request.messages.at(-1);
      const slow = last?.role === "user" && typeof last.content === "string" && last.content.includes("慢");
      if (slow) {
        for (let index = 0; index < 200; index++) {
          await delay(30);
          if (options?.signal?.aborted) throw new ProviderError("cancelled", this.id, "Cancelled");
          yield { type: "text-delta", index: 0, text: "正在回答…" };
          slowStarted.resolve();
        }
      }
      const lastUser = request.messages.findLastIndex(message => message.role === "user");
      const toolCount = request.messages.slice(lastUser + 1).filter(message => message.role === "tool").length;
      const final = toolCount >= 2;
      const reasoning = toolCount === 0 ? "先查询后端时间。" : toolCount === 1 ? "已取得时间，再次确认。" : "根据结果计算剩余时间。";
      yield { type: "reasoning-delta", index: 0, text: reasoning };
      const content: CompletionResult["message"]["content"] = [{ type: "reasoning", text: reasoning }];
      if (final) {
        yield { type: "text-delta", index: 1, text: "后端时间已读取，" };
        if (!answerPaused) { answerPaused = true; answerStarted.resolve(); await answerGate.promise; }
        yield { type: "text-delta", index: 1, text: "今天剩余时间已计算。" };
        content.push({ type: "text", text: "后端时间已读取，今天剩余时间已计算。" });
      } else {
        if (toolCount === 0) content.push({ type: "text", text: "正在读取后端时间。" });
        content.push({ type: "tool-call", id: `time-${calls}`, name: "get_backend_time", arguments: {} });
      }
      const result: CompletionResult = {
        providerId: this.id, model: request.model, finishReason: final ? "stop" : "tool-calls",
        message: { role: "assistant", content },
      };
      yield { type: "done", result };
    },
  };
  registry.registerAdapter({ protocol: "openai-chat", create: config => ({ ...provider, id: config.id }) });
  const { models } = await memoryModelConfiguration(registry);
  await configureChat(models);
  const store = new SqliteChatStore(resolve(temp, "test.sqlite"));
  const clock = createBackendTimeTool();
  const tools = [{ ...clock, execute: async (args: Parameters<typeof clock.execute>[0], signal: AbortSignal) => {
    if (!toolPaused) { toolPaused = true; await toolGate.promise; }
    return clock.execute(args, signal);
  } }];
  const service = new RunService({ store, models, runtime: createPiRuntime(), tools });
  const token = randomUUID() + randomUUID();
  const server = createBackendServer({ token, service, models, toolNames: tools.map(tool => tool.name) });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => {
    await service.stop(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  env.ALICE_E2E_URL = `http://127.0.0.1:${address.port}`;
  env.ALICE_DESKTOP_DATA_DIR = resolve(temp, "desktop");
  delete env.ELECTRON_RUN_AS_NODE;
  let application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env, timeout: 30_000 });
  t.after(async () => { await application.close(); });
  let page = await application.firstWindow();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const connect = async () => {
    await page.getByTestId("access-token").fill(token);
    await page.getByTestId("connect").click();
    await page.getByTestId("connection-status").filter({ hasText: "已连接" }).waitFor();
    await page.getByTestId("workspace").waitFor({ state: "visible" });
  };
  await page.getByTestId("connection-dialog").waitFor({ state: "visible" });
  assert.ok(!await page.getByTestId("workspace").isVisible());
  await page.keyboard.press("Escape");
  assert.ok(await page.getByTestId("connection-dialog").isVisible());
  await page.getByTestId("access-token").fill("invalid-token");
  await page.getByTestId("connect").click();
  await page.getByTestId("connection-error").waitFor();
  assert.ok(!await page.getByTestId("workspace").isVisible());
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-setup.png") });
  await connect();
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  const saved = await readFile(resolve(temp, "desktop/connection.json"), "utf8");
  assert.ok(!saved.includes(token));
  assert.deepEqual(Object.keys(JSON.parse(saved)), ["baseUrl", "encryptedToken"]);
  assert.equal(await page.getByTestId("access-token").inputValue(), "");
  await page.getByTestId("message-input").fill("读取后端当前时间，计算今天还剩多久");
  await page.getByTestId("send").click();
  const contentOrder = () => page.locator(".message.assistant").last().evaluate(article =>
    Array.from(article.children).flatMap(child => child.classList.contains("reasoning") ? ["reasoning"]
      : child.classList.contains("tool-section") ? ["tool"] : child.classList.contains("message-body") ? ["text"] : []));
  await page.locator(".tool-card.running").waitFor({ state: "visible" });
  assert.deepEqual(await contentOrder(), ["reasoning", "text", "tool"]);
  assert.match(await page.getByTestId("run-status").innerText(), /正在使用工具：读取后端时间/);
  assert.ok(!await page.getByTestId("messages").getByText("正在准备回答…", { exact: true }).isVisible());
  await page.locator(".message.assistant .reasoning summary").first().click();
  await page.locator(".message.assistant .tool-section summary").first().click();
  await page.locator(".message.assistant .tool-section summary").first().click();
  toolGate.resolve();
  await answerStarted.promise;
  await page.getByTestId("run-status").filter({ hasText: "思考中" }).waitFor();
  assert.equal(await page.getByTestId("messages").getByText("后端时间已读取，", { exact: true }).count(), 0);
  assert.deepEqual(await contentOrder(), ["reasoning", "text", "tool", "reasoning", "tool"]);
  const expectedOrder = ["reasoning", "text", "tool", "reasoning", "tool", "reasoning", "text"];
  assert.ok(await page.locator(".message.assistant .reasoning").first().evaluate(details => (details as HTMLDetailsElement).open));
  assert.ok(await page.locator(".message.assistant .tool-section").first().evaluate(details => (details as HTMLDetailsElement).open));
  await page.locator(".message.assistant .tool-section summary").first().click();
  answerGate.resolve();
  await page.getByTestId("run-status").filter({ hasText: "已完成" }).waitFor();
  assert.deepEqual(await contentOrder(), expectedOrder);
  assert.ok(!await page.locator(".message.assistant .tool-section").first().evaluate(details => (details as HTMLDetailsElement).open));
  assert.match(await page.getByTestId("messages").innerText(), /后端时间已读取/);
  assert.match(await page.getByTestId("messages").innerText(), /工具活动/);
  // Settings are separate from first-run setup; navigating and dismissing drafts
  // must preserve the current conversation and the saved backend connection.
  await page.getByTestId("open-settings").click();
  const settingsDialog = page.getByTestId("settings-dialog");
  await settingsDialog.waitFor({ state: "visible" });
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  assert.equal(await page.getByTestId("settings-current-url").innerText(), env.ALICE_E2E_URL);
  const settingsNav = page.getByRole("navigation", { name: "设置分类" });
  for (const name of ["模型服务", "工具与权限", "记忆", "平台接入"]) {
    await settingsNav.getByRole("button", { name: new RegExp(name) }).click();
    assert.ok(await settingsDialog.getByRole("heading", { name, exact: true }).isVisible());
    assert.ok(!await page.getByTestId("backend-url").isVisible());
  }
  await settingsNav.getByRole("button", { name: "后端连接", exact: true }).click();
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-settings.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620); });
  assert.ok(await settingsDialog.evaluate(dialog => {
    const bounds = dialog.getBoundingClientRect();
    return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }));
  await page.getByTestId("connect").scrollIntoViewIfNeeded();
  assert.ok(await page.getByTestId("connect").evaluate(button => {
    const bounds = button.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= innerHeight;
  }));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-settings-compact.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820); });
  await page.getByTestId("backend-url").fill("http://localhost:4999");
  await page.getByTestId("access-token").fill("unsaved-token");
  await page.keyboard.press("Escape");
  assert.ok(!await settingsDialog.isVisible());
  assert.equal(await page.getByTestId("access-token").inputValue(), "");
  assert.equal(await readFile(resolve(temp, "desktop/connection.json"), "utf8"), saved);
  assert.ok(await page.getByTestId("open-settings").evaluate(button => button === document.activeElement));
  await page.getByTestId("open-settings").click();
  assert.equal(await page.getByTestId("backend-url").inputValue(), env.ALICE_E2E_URL);
  await page.getByTestId("access-token").fill("invalid-token");
  await page.getByTestId("connect").click();
  await page.getByTestId("connection-error").waitFor();
  assert.ok(await settingsDialog.isVisible());
  assert.ok(await page.getByTestId("workspace").isVisible());
  assert.match(await page.getByTestId("messages").innerText(), /后端时间已读取/);
  assert.equal(await readFile(resolve(temp, "desktop/connection.json"), "utf8"), saved);
  await page.getByTestId("close-settings").click();
  await page.getByTestId("open-settings").click();
  assert.ok(!await page.getByTestId("connection-error").isVisible());
  // A blank token reuses the encrypted saved credential for this backend.
  await page.getByTestId("connect").click();
  await settingsDialog.waitFor({ state: "hidden" });
  await page.getByTestId("workspace").waitFor({ state: "visible" });
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-desktop.png") });
  // Restart the whole client: connection restores, business data comes from the backend.
  await page.evaluate(() => localStorage.setItem("temporary-probe", "not-persistent"));
  await application.close();
  application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env, timeout: 30_000 });
  page = await application.firstWindow();
  await page.getByTestId("workspace").waitFor({ state: "visible" });
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  assert.equal(await page.evaluate(() => localStorage.getItem("temporary-probe")), null);
  await page.getByTestId("messages").getByText("后端时间已读取，今天剩余时间已计算。", { exact: true }).waitFor();
  assert.deepEqual(await contentOrder(), expectedOrder);
  await page.getByTestId("message-input").fill("请慢慢回答");
  await page.getByTestId("send").click();
  await page.getByTestId("cancel").waitFor({ state: "visible" });
  await slowStarted.promise;
  await page.getByTestId("run-status").filter({ hasText: "思考中" }).waitFor();
  assert.equal(await page.locator(".message.assistant").last().locator(".message-body").count(), 0);
  await page.getByTestId("cancel").click();
  await page.getByTestId("run-status").filter({ hasText: "已停止" }).waitFor();
  assert.deepEqual(await contentOrder(), ["text"]);
  assert.match(await page.locator(".message.assistant").last().innerText(), /以下内容未完成/);
  assert.match(await page.locator(".message.assistant").last().innerText(), /正在回答…/);
  await page.getByTestId("message-input").fill("再次读取时间");
  assert.ok(await page.getByTestId("send").isEnabled());
  const detail = service.conversation(service.listConversations()[0]!.id);
  assert.ok(detail.runs.some(run => run.status === "completed" && run.content.filter(part => part.type === "tool").length === 2));
  assert.ok(detail.runs.some(run => run.status === "cancelled"));
  assert.deepEqual(errors, []);
  const isolation = await page.evaluate(() => ({ node: typeof (globalThis as Record<string, unknown>).require, bridge: typeof window.alice }));
  assert.deepEqual(isolation, { node: "undefined", bridge: "object" });
  // Saved settings cannot bypass connectivity verification on a later startup.
  await application.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env, timeout: 30_000 });
  page = await application.firstWindow();
  await page.getByTestId("connection-error").waitFor();
  assert.ok(await page.getByTestId("connection-dialog").isVisible());
  assert.ok(!await page.getByTestId("workspace").isVisible());
});
