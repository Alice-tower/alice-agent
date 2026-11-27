import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { API_VERSION } from "../../src/api/contracts.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { _electron } from "playwright";
import { fixture, sse, chunk } from "../provider/fixture.ts";

test("desktop manages backend developer options, suppliers, reusable model policies and feature assignments independently", { timeout: 90_000 }, async t => {
  const directory = resolve("tmp/model-settings-e2e", randomUUID()); await mkdir(directory, { recursive: true });
  const token = randomUUID() + randomUUID();
  let modelsMode: "success" | "empty" | "unauthorized" | "timeout" = "success";
  let modelsGate: Promise<void> | undefined;
  const remote = await fixture(t, async (request, response) => {
    if (request.path.endsWith("/models")) {
      await modelsGate;
      if (modelsMode === "timeout") return;
      if (modelsMode === "unauthorized") { response.writeHead(401); response.end(); return; }
      response.end(JSON.stringify({ data: modelsMode === "empty" ? [] : [{ id: "chat-model" }, { id: "analysis-model" }] }));
    }
    else sse(response, [chunk({ content: "首选策略已生效。" }), chunk({}, "stop")]);
  });
  const cheap = await fixture(t, (request, response) => {
    if (request.path.endsWith("/models")) response.end(JSON.stringify({ data: [{ id: "cheap-model" }] }));
    else sse(response, [chunk({ content: "轻量策略已生效。" }), chunk({}, "stop")]);
  });
  const deepSeek = await fixture(t, (request, response) => {
    assert.equal(request.headers.authorization, "Bearer deepseek-e2e-key");
    if (request.path.endsWith("/models")) response.end(JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] }));
    else sse(response, [chunk({ reasoning_content: "先分析。" }), chunk({ content: "DeepSeek 策略已生效。" }, "stop")]);
  });
  const startBackend = async () => {
    const vertexCatalog = new URL("./fixtures/vertex-catalog.ts", import.meta.url).href;
    const processHandle = spawn(process.execPath, ["--import", vertexCatalog, resolve("dist/backend/main.js")], {
      env: { ...process.env, ALICE_HOST: "127.0.0.1", ALICE_PORT: "0", ALICE_ACCESS_TOKEN: token, ALICE_DATA_DIR: directory, ALICE_SECRETS_DIR: resolve(directory, "secrets") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processHandle.stderr.resume();
    const stop = async () => {
      if (processHandle.exitCode !== null) return;
      const exited = new Promise<void>(resolve => { processHandle.once("exit", () => resolve()); }); processHandle.kill("SIGTERM"); await exited;
    };
    t.after(stop);
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Backend startup timed out")), 15_000);
      processHandle.once("exit", () => { clearTimeout(timer); reject(new Error("Backend could not start")); });
      processHandle.stdout.on("data", (buffer: Buffer) => {
        output += buffer.toString(); const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
      });
    });
    return { baseUrl, stop };
  };
  const backend = await startBackend();
  // Inject read/write failures between the real desktop and backend, without mocking the bridge.
  let failSettingsRefresh = false;
  let failInfoRefresh = false;
  let failMutation = false;
  let infoRequests = 0;
  let mockVertexDiscovery = false;
  let vertexProviderId: string | undefined;
  const vertexConnectionTests: unknown[] = [];
  const vertexModels = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
  ];
  const apiPath = `/api/v${API_VERSION}`;
  const settingsMutation = new RegExp(`^${apiPath}/(providers|model-policies|model-usages|developer-settings)(?:/|$)`);
  const proxy = createServer((request, response) => {
    if (mockVertexDiscovery && request.method === "POST" && (request.url === `${apiPath}/providers/test` ||
      request.url === `${apiPath}/providers/${vertexProviderId}/test`)) {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        vertexConnectionTests.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(vertexModels));
      });
      return;
    }
    const settingsRead = request.method === "GET" && request.url === `${apiPath}/model-settings`;
    const infoRead = request.method === "GET" && request.url === `${apiPath}/info`;
    const mutation = request.method !== "GET" && settingsMutation.test(request.url ?? "");
    if (infoRead) infoRequests++;
    if ((settingsRead && failSettingsRefresh) || (infoRead && failInfoRefresh) || (mutation && failMutation)) {
      if (settingsRead) failSettingsRefresh = false;
      if (infoRead) failInfoRefresh = false;
      if (mutation) failMutation = false;
      request.resume();
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "unavailable", message: mutation ? "保存请求失败" : "配置刷新失败" } }));
      return;
    }
    const upstream = httpRequest(new URL(request.url ?? "/", backend.baseUrl), { method: request.method ?? "GET", headers: request.headers }, incoming => {
      response.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(response);
    });
    upstream.on("error", error => response.destroy(error));
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  t.after(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
  });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, { ALICE_DESKTOP_DATA_DIR: resolve(directory, "desktop"), ALICE_E2E_URL: `http://127.0.0.1:${proxyAddress.port}` });
  const application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env });
  t.after(async () => { await application.close(); });
  const page = await application.firstWindow();
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.getByTestId("access-token").fill(token); await page.getByTestId("connect").click();
  await page.getByTestId("workspace").waitFor({ state: "visible" });
  assert.equal(await page.locator("#provider-select,#model-select").count(), 0);
  assert.ok(await page.getByTestId("send").isDisabled());
  const idle = () => page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#close-settings")?.disabled);
  const openModels = async () => {
    await page.getByTestId("open-settings").click();
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "模型服务", exact: true }).click(); await idle();
  };
  const tab = (name: string) => page.getByRole("tab", { name, exact: true }).click();
  const state = () => page.evaluate(async () => {
    const result = await window.alice.modelSettings();
    if (!result.ok) throw new Error(result.error);
    return result.value;
  });
  const refreshFailure = async (action: () => Promise<unknown>, success: string, failedRead: "settings" | "info" = "settings") => {
    if (failedRead === "settings") failSettingsRefresh = true;
    else failInfoRefresh = true;
    const before = infoRequests;
    await action(); await idle();
    assert.equal(failSettingsRefresh || failInfoRefresh, false, "the injected read failure must be exercised");
    assert.ok(infoRequests > before, "chat readiness must refresh even when the settings read fails");
    const message = await page.getByTestId("model-feedback").innerText();
    assert.ok(message.startsWith(success));
    assert.match(message, /刷新失败.*无需重复提交/);
  };
  const addProvider = async (name: string, baseUrl: string, key = "") => {
    await page.getByTestId("add-provider").click(); await page.getByTestId("provider-name").fill(name);
    await page.getByTestId("provider-url").fill(baseUrl); if (key) await page.getByTestId("provider-key").fill(key);
    await page.getByTestId("save-provider").click(); await page.getByTestId("provider-form").waitFor({ state: "hidden" }); await idle();
  };
  await page.getByTestId("open-settings").click();
  const openDeveloper = async () => {
    await page.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "开发者选项", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector<HTMLInputElement>("#client-session-timeout")?.disabled);
  };
  await openDeveloper();
  assert.equal(await page.getByTestId("client-session-timeout").inputValue(), "30");
  await page.getByTestId("client-session-timeout").fill("19");
  assert.equal(await page.getByTestId("client-session-timeout").evaluate(input => (input as HTMLInputElement).checkValidity()), false);
  await page.getByTestId("client-session-timeout").fill("45");
  failMutation = true; await page.getByTestId("save-developer-settings").click(); await idle();
  assert.match(await page.getByTestId("developer-feedback").innerText(), /503/);
  assert.equal(await page.getByTestId("client-session-timeout").inputValue(), "45");
  await assert.rejects(() => readFile(resolve(directory, "developer-settings.json"), "utf8"), { code: "ENOENT" });
  await page.getByTestId("save-developer-settings").click(); await idle();
  assert.match(await page.getByTestId("developer-feedback").innerText(), /已保存.*立即生效/);
  assert.deepEqual(JSON.parse(await readFile(resolve(directory, "developer-settings.json"), "utf8")), { clientSessionTimeoutSeconds: 45 });
  assert.deepEqual(Object.keys(JSON.parse(await readFile(resolve(directory, "desktop/connection.json"), "utf8"))), ["baseUrl", "encryptedToken"]);
  await page.screenshot({ path: resolve(directory, "developer-options.png") });
  await page.getByTestId("client-session-timeout").fill("90");
  await page.getByTestId("close-settings").click(); await page.getByTestId("open-settings").click();
  await openDeveloper(); assert.equal(await page.getByTestId("client-session-timeout").inputValue(), "45");
  await page.getByTestId("close-settings").click();
  await openModels(); await tab("供应商");
  await page.getByTestId("add-provider").click();
  assert.equal(await page.getByTestId("provider-token-field").inputValue(), "both");
  // Connection tests work without a name, keep feedback beside the clicked
  // control in a scrolled compact window, and never save or generate text.
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620); });
  await page.getByTestId("provider-url").fill(remote.baseUrl);
  await page.getByTestId("provider-key").fill("model-secret-e2e");
  const testButton = page.getByTestId("test-provider");
  const testFeedback = page.getByTestId("provider-test-feedback");
  const inView = () => testFeedback.evaluate(element => {
    const box = element.getBoundingClientRect();
    const viewport = element.closest(".settings-content")!.getBoundingClientRect();
    return box.top >= viewport.top && box.bottom <= viewport.bottom;
  });
  const gate = Promise.withResolvers<void>(); t.after(() => gate.resolve()); modelsGate = gate.promise;
  await testButton.click();
  await testFeedback.filter({ hasText: "最多等待 10 秒" }).waitFor();
  assert.equal(await testButton.innerText(), "测试中…");
  assert.equal(await testButton.getAttribute("aria-busy"), "true");
  assert.ok(await testButton.isDisabled());
  assert.equal(await page.getByTestId("save-provider").innerText(), "保存供应商");
  assert.ok(await inView());
  modelsGate = undefined; gate.resolve(); await idle();
  assert.match(await testFeedback.innerText(), /连接成功，获取到 2 个模型/);
  assert.equal(await testButton.innerText(), "测试连接");
  assert.equal(await testButton.getAttribute("aria-busy"), "false");
  assert.ok(await inView());
  assert.ok(!await page.getByTestId("model-feedback").isVisible());
  await page.screenshot({ path: resolve(directory, "provider-test-success-compact.png") });
  assert.equal((await state()).providers.length, 0);
  assert.equal(await page.getByTestId("provider-name").inputValue(), "");
  assert.ok(!await page.getByTestId("provider-name").evaluate(input => (input as HTMLInputElement).checkValidity()));
  assert.match(await page.locator("#provider-test-scope").innerText(), /不验证生成及输出长度参数/);

  await page.getByTestId("provider-key").fill("wrong-key");
  assert.ok(!await testFeedback.isVisible(), "editing configuration invalidates the old result");
  modelsMode = "unauthorized";
  await testButton.click(); await idle();
  assert.match(await testFeedback.innerText(), /连接测试失败.*检查 API 密钥/);
  assert.equal(await testFeedback.getAttribute("data-error"), "true");
  assert.ok(await inView());
  modelsMode = "timeout";
  await testButton.click();
  await testFeedback.filter({ hasText: "响应超时" }).waitFor({ timeout: 15_000 }); await idle();
  assert.ok(!await testButton.isDisabled());
  assert.ok(await inView());
  modelsMode = "empty";
  await testButton.click(); await idle();
  assert.match(await testFeedback.innerText(), /连接成功，但未返回可用模型/);
  modelsMode = "success";
  const beforeInvalid = remote.requests.length;
  await page.getByTestId("provider-url").fill("invalid-url");
  await testButton.click(); await idle();
  assert.match(await testFeedback.innerText(), /连接测试失败.*请检查 API 地址和密钥/);
  assert.equal(remote.requests.length, beforeInvalid);
  assert.equal(remote.requests.filter(request => request.path.endsWith("/chat/completions")).length, 0);
  assert.equal((await state()).providers.length, 0);
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820); });
  await page.getByTestId("provider-name").fill("主要服务");
  await page.getByTestId("provider-url").fill(remote.baseUrl);
  await page.getByTestId("provider-key").fill("model-secret-e2e");
  failMutation = true;
  await page.getByTestId("save-provider").click(); await idle();
  assert.match(await page.getByTestId("model-feedback").innerText(), /后端暂时无法完成请求（503）/);
  assert.ok(await page.getByTestId("provider-form").isVisible());
  assert.equal(await page.getByTestId("provider-name").inputValue(), "主要服务");
  assert.equal((await state()).providers.length, 0);
  await refreshFailure(() => page.getByTestId("save-provider").click(), "供应商已保存。");
  assert.ok(!await page.getByTestId("provider-form").isVisible());
  await page.getByTestId("provider-list").getByRole("button", { name: "编辑 主要服务", exact: true }).waitFor();
  assert.equal((await state()).providers.length, 1);
  await refreshFailure(() => addProvider("轻量服务", cheap.baseUrl), "供应商已保存。", "info");
  assert.equal(await page.locator("#provider-models,#provider-default-model,#provider-no-key").count(), 0);
  assert.equal((await state()).policies.length, 0);
  await page.getByTestId("provider-list").getByRole("button", { name: "编辑 主要服务", exact: true }).click();
  assert.equal(await page.getByTestId("provider-token-field").inputValue(), "both");
  assert.equal(await page.getByTestId("provider-key-state").innerText(), "已配置密钥");
  assert.ok(!await page.getByTestId("provider-key").isVisible());
  await page.getByTestId("replace-provider-key").click(); await page.getByTestId("provider-key").fill("replacement-secret");
  await page.getByTestId("undo-provider-key").click();
  await refreshFailure(() => page.getByTestId("save-provider").click(), "供应商已保存。");
  assert.equal((await state()).providers.length, 2, "editing after a refresh failure must not create a duplicate");
  const data = await state();
  const primaryProvider = data.providers.find((item: { name: string }) => item.name === "主要服务");
  const cheapProvider = data.providers.find((item: { name: string }) => item.name === "轻量服务");
  assert.ok(primaryProvider && cheapProvider);
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-providers.png") });

  await tab("模型策略"); await page.getByTestId("add-policy").click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "policy-provider");
  assert.ok(!await page.getByTestId("policy-model-section").isVisible());
  assert.ok(!await page.getByTestId("policy-configuration").isVisible());
  assert.ok(!await page.getByTestId("policy-name").isVisible());
  assert.ok(await page.getByTestId("policy-name").isDisabled());
  assert.ok(!await page.getByTestId("save-policy").isVisible());
  await page.screenshot({ path: resolve(directory, "policy-step-provider.png") });
  modelsMode = "empty";
  await page.getByTestId("policy-provider").selectOption(primaryProvider.id); await idle();
  assert.ok(await page.getByTestId("policy-model-section").isVisible());
  assert.ok(await page.getByTestId("policy-model").isDisabled());
  assert.ok(!await page.getByTestId("policy-configuration").isVisible());
  assert.match(await page.locator("#policy-model-hint").innerText(), /未返回可用模型/);
  modelsMode = "unauthorized";
  await page.getByTestId("refresh-policy-models").click(); await idle();
  assert.match(await page.locator("#policy-model-hint").innerText(), /获取失败.*刷新列表/);
  assert.ok(!await page.getByTestId("save-policy").isVisible());
  modelsMode = "success";
  const policyGate = Promise.withResolvers<void>(); t.after(() => policyGate.resolve()); modelsGate = policyGate.promise;
  await page.getByTestId("refresh-policy-models").click();
  await page.locator("#policy-model-hint").filter({ hasText: "正在获取模型列表" }).waitFor();
  assert.ok(await page.getByTestId("policy-model").isDisabled());
  assert.ok(!await page.getByTestId("policy-configuration").isVisible());
  modelsGate = undefined; policyGate.resolve(); await idle();
  assert.equal(await page.getByTestId("policy-model").evaluate(element => element.tagName), "SELECT");
  assert.ok(!await page.getByTestId("policy-name").isVisible());
  await page.screenshot({ path: resolve(directory, "policy-step-model.png") });
  await page.getByTestId("policy-model").selectOption("chat-model");
  assert.ok(await page.getByTestId("policy-configuration").isVisible());
  assert.ok(await page.getByTestId("policy-name").isVisible());
  assert.ok(await page.getByTestId("save-policy").isVisible());
  for (const field of ["policy-thinking-enabled", "policy-reasoning-effort", "policy-thinking-budget", "policy-verbosity"]) {
    assert.equal(await page.getByTestId(field).inputValue(), "");
  }
  assert.equal(await page.locator("#policy-temperature, #policy-top-p").count(), 0);
  await page.getByTestId("policy-max-tokens").fill("64");
  await page.getByTestId("policy-thinking-enabled").selectOption("false");
  await page.getByTestId("policy-reasoning-effort").selectOption("high");
  await page.getByTestId("policy-thinking-budget").fill("16");
  await page.getByTestId("policy-verbosity").selectOption("low");
  await page.getByTestId("policy-name").fill("日常助手");
  await page.getByTestId("save-policy").click(); await idle();
  assert.match(await page.getByTestId("model-feedback").innerText(), /关闭思考时.*必须留空/);
  assert.equal((await state()).policies.length, 0);
  await page.getByTestId("policy-thinking-enabled").selectOption("true");
  await page.getByTestId("policy-model").selectOption("analysis-model");
  assert.equal(await page.getByTestId("policy-max-tokens").inputValue(), "64");
  assert.equal(await page.getByTestId("policy-reasoning-effort").inputValue(), "high");
  assert.equal(await page.getByTestId("policy-thinking-budget").inputValue(), "16");
  await page.getByTestId("policy-model").selectOption("");
  assert.ok(!await page.getByTestId("policy-configuration").isVisible());
  assert.ok(await page.getByTestId("policy-name").isDisabled());
  await page.getByTestId("policy-model").selectOption("chat-model");
  assert.equal(await page.getByTestId("policy-name").inputValue(), "日常助手");
  await page.getByTestId("policy-verbosity").scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-policy-editor.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620); });
  await page.getByTestId("save-policy").scrollIntoViewIfNeeded();
  assert.ok(await page.getByTestId("save-policy").evaluate(button => { const bounds = button.getBoundingClientRect(); return bounds.top >= 0 && bounds.bottom <= innerHeight; }));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-policy-compact.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820); });
  failMutation = true;
  await page.getByTestId("save-policy").click(); await idle();
  assert.ok(await page.getByTestId("policy-form").isVisible());
  assert.equal(await page.getByTestId("policy-name").inputValue(), "日常助手");
  assert.equal((await state()).policies.length, 0);
  await refreshFailure(() => page.getByTestId("save-policy").click(), "模型策略已保存");
  assert.ok(!await page.getByTestId("policy-form").isVisible());
  await page.getByTestId("policy-list").getByRole("button", { name: "编辑策略 日常助手", exact: true }).waitFor();
  assert.equal((await state()).policies.length, 1);
  await page.getByTestId("policy-list").getByRole("button", { name: "编辑策略 日常助手", exact: true }).click();
  await idle();
  assert.equal(await page.getByTestId("policy-thinking-enabled").inputValue(), "true");
  assert.equal(await page.getByTestId("policy-reasoning-effort").inputValue(), "high");
  assert.equal(await page.getByTestId("policy-thinking-budget").inputValue(), "16");
  assert.equal(await page.getByTestId("policy-verbosity").inputValue(), "low");
  await page.getByTestId("policy-provider").selectOption(cheapProvider.id); await idle();
  assert.equal(await page.getByTestId("policy-model").inputValue(), "");
  assert.ok(!await page.getByTestId("policy-configuration").isVisible());
  assert.ok(!await page.getByTestId("save-policy").isVisible());
  for (const field of ["policy-thinking-enabled", "policy-reasoning-effort", "policy-thinking-budget", "policy-verbosity"]) {
    assert.equal(await page.getByTestId(field).inputValue(), "", "changing provider must clear model-specific settings");
  }
  await page.locator("#cancel-policy").click();
  await page.getByTestId("add-policy").click();
  await page.getByTestId("policy-provider").selectOption(cheapProvider.id); await idle();
  await page.getByTestId("policy-model").selectOption("cheap-model");
  await page.getByTestId("policy-name").fill("轻量标题");
  await page.getByTestId("save-policy").click(); await page.getByTestId("policy-form").waitFor({ state: "hidden" }); await idle();
  const policies = (await state()).policies;
  const daily = policies.find((item: { name: string }) => item.name === "日常助手");
  const title = policies.find((item: { name: string }) => item.name === "轻量标题");
  assert.ok(daily && title);
  assert.ok((await state()).usages.every((usage: { primaryPolicyId: string | null }) => usage.primaryPolicyId === null));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-policies.png") });
  await tab("功能使用");
  assert.ok(await page.locator("#fallback-chat").isDisabled());
  assert.ok(await page.getByTestId("model-usages").getByText("后续开发", { exact: true }).first().isVisible());
  assert.equal(await page.getByTestId("usage-chat").inputValue(), "");
  await page.getByTestId("usage-title").selectOption(title.id);
  await page.getByTestId("usage-default").selectOption(daily.id);
  failMutation = true;
  await page.getByTestId("save-usage-default").click(); await idle();
  assert.equal(await page.getByTestId("usage-default").inputValue(), daily.id);
  assert.equal(await page.getByTestId("usage-title").inputValue(), title.id);
  assert.ok((await state()).usages.every((usage: { primaryPolicyId: string | null }) => usage.primaryPolicyId === null));
  await refreshFailure(() => page.getByTestId("save-usage-default").click(), "功能使用配置已保存");
  assert.equal(await page.getByTestId("usage-default").inputValue(), daily.id);
  assert.equal(await page.getByTestId("usage-title").inputValue(), title.id, "saving one usage must preserve other drafts");
  assert.equal((await state()).usages.find((usage: { usage: string }) => usage.usage === "title")?.primaryPolicyId, null, "other drafts must not be saved implicitly");
  assert.match(await page.getByTestId("usage-chat").locator("option:checked").innerText(), /继承主策略 · 日常助手/);
  await page.getByTestId("usage-title").selectOption(title.id); await page.getByTestId("save-usage-title").click(); await idle();
  await page.getByTestId("usage-title").selectOption("");
  await page.getByTestId("save-usage-default").click(); await idle();
  assert.equal(await page.getByTestId("usage-title").inputValue(), "", "an unsaved inheritance choice must also survive a successful refresh");
  assert.equal((await state()).usages.find((usage: { usage: string }) => usage.usage === "title")?.primaryPolicyId, title.id);
  await page.getByTestId("usage-title").selectOption(title.id);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-usages.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620); });
  const primaryBounds = await page.getByTestId("usage-chat").boundingBox();
  const fallbackBounds = await page.locator("#fallback-chat").boundingBox();
  assert.ok(primaryBounds && fallbackBounds && Math.abs(primaryBounds.y - fallbackBounds.y) < 1 && primaryBounds.x + primaryBounds.width <= fallbackBounds.x);
  assert.ok(await page.getByTestId("model-usages").evaluate(element => element.scrollWidth <= element.clientWidth));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-model-usages-compact.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820); });
  await page.getByTestId("close-settings").click();
  assert.ok(!await page.getByTestId("error").isVisible());
  await page.getByTestId("message-input").fill("你好"); await page.getByTestId("send").click();
  await page.getByTestId("run-status").filter({ hasText: "已完成" }).waitFor();
  const call = remote.requests.find(request => request.path.endsWith("/chat/completions"));
  assert.equal(call?.headers.authorization, "Bearer model-secret-e2e");
  assert.equal(call?.body.model, "chat-model");
  assert.equal(call?.body.max_completion_tokens, 64);
  assert.equal(call?.body.max_tokens, 64);
  assert.equal(call?.body.reasoning_effort, "high");
  assert.equal(call?.body.thinking_token_budget, 16);
  assert.equal(call?.body.verbosity, "low");
  assert.equal(cheap.requests.filter(request => request.path.endsWith("/chat/completions")).length, 0, "saving a title assignment must not claim title generation is implemented");
  assert.match(await page.getByTestId("messages").innerText(), /模型策略 · 日常助手/);
  await page.getByTestId("messages").getByText("模型策略 · 日常助手", { exact: true }).click();
  assert.match(await page.getByTestId("messages").innerText(), /思考强度 high.*思考预算 16 Token.*回答详略 简洁/);

  await openModels(); await tab("供应商");
  const editMainProvider = page.getByTestId("provider-list").getByRole("button", { name: "编辑 主要服务", exact: true });
  const providerType = page.getByTestId("provider-protocol");
  const providerTypeHint = page.locator("#provider-protocol-hint");
  await editMainProvider.click();
  assert.ok(await providerType.isDisabled());
  assert.ok(await providerTypeHint.isVisible());
  assert.equal(await providerType.getAttribute("aria-describedby"), "provider-protocol-hint");
  assert.match(await providerTypeHint.innerText(), /策略引用/);
  assert.ok(await page.getByTestId("save-provider").isEnabled());
  await page.locator("#cancel-provider").click();
  await page.getByTestId("provider-list").getByRole("button", { name: "删除 主要服务", exact: true }).click();
  await page.getByTestId("confirm-model-delete").click(); await page.getByTestId("model-feedback").filter({ hasText: "仍被模型策略引用" }).waitFor();
  await tab("模型策略");
  await page.getByTestId("policy-list").getByRole("button", { name: "删除策略 日常助手", exact: true }).click();
  await page.getByTestId("confirm-model-delete").click(); await page.getByTestId("model-feedback").filter({ hasText: "主策略引用" }).waitFor();
  await tab("功能使用");
  await page.getByTestId("usage-chat").selectOption(daily.id); await page.getByTestId("save-usage-chat").click(); await idle();
  await page.getByTestId("usage-default").selectOption(title.id); await page.getByTestId("save-usage-default").click(); await idle();
  assert.equal((await page.evaluate(async () => { const result = await window.alice.info(); if (!result.ok) throw new Error(result.error); return result.value; })).chatPolicy?.id, daily.id);
  await page.getByTestId("usage-chat").selectOption(""); await page.getByTestId("save-usage-chat").click(); await idle();
  assert.match(await page.getByTestId("usage-chat").locator("option:checked").innerText(), /继承主策略 · 轻量标题/);
  await page.getByTestId("close-settings").click();
  await page.getByTestId("message-input").fill("第二次"); await page.getByTestId("send").click();
  await page.getByTestId("messages").getByText("轻量策略已生效。", { exact: true }).waitFor();
  await page.getByTestId("run-status").filter({ hasText: "已完成" }).waitFor();
  assert.equal(cheap.requests.at(-1)?.headers.authorization, undefined);
  for (const field of ["max_tokens", "max_completion_tokens", "reasoning_effort", "thinking_token_budget", "verbosity"]) assert.equal(cheap.requests.at(-1)?.body[field], undefined);
  assert.match(await page.getByTestId("messages").innerText(), /模型策略 · 日常助手/);
  await openModels(); await tab("模型策略");
  await page.getByTestId("policy-list").getByRole("button", { name: "删除策略 日常助手", exact: true }).click();
  await refreshFailure(() => page.getByTestId("confirm-model-delete").click(), "配置已删除。");
  assert.equal(await page.getByRole("button", { name: "编辑策略 日常助手", exact: true }).count(), 0);
  await tab("供应商");
  await editMainProvider.click();
  assert.ok(await providerType.isEnabled());
  assert.ok(!await providerTypeHint.isVisible());
  assert.equal(await providerType.getAttribute("aria-describedby"), null);
  await page.locator("#cancel-provider").click();
  await page.getByTestId("provider-list").getByRole("button", { name: "删除 主要服务", exact: true }).click();
  await refreshFailure(() => page.getByTestId("confirm-model-delete").click(), "配置已删除。");
  assert.equal(await page.getByRole("button", { name: "编辑 主要服务", exact: true }).count(), 0);
  await page.getByTestId("provider-list").getByRole("button", { name: "编辑 轻量服务", exact: true }).waitFor();
  assert.doesNotMatch(await readFile(resolve(directory, "model-settings.json"), "utf8"), /model-secret-e2e/);

  // A named provider type supplies its own connection defaults and parameter UI.
  await page.getByTestId("add-provider").click();
  await page.getByTestId("provider-protocol").selectOption("deepseek");
  assert.equal(await page.getByTestId("provider-name").inputValue(), "DeepSeek");
  assert.equal(await page.getByTestId("provider-url").inputValue(), "https://api.deepseek.com");
  assert.equal(await page.getByTestId("provider-token-field").inputValue(), "max_tokens");
  assert.ok(!await page.locator("#provider-compatibility").isVisible());
  await page.getByTestId("test-provider").click(); await idle();
  assert.match(await page.getByTestId("provider-test-feedback").innerText(), /需要 API 密钥/);
  assert.equal(deepSeek.requests.length, 0);
  await page.getByTestId("provider-url").fill(deepSeek.baseUrl);
  await page.getByTestId("provider-key").fill("deepseek-e2e-key");
  await page.getByTestId("test-provider").click(); await idle();
  assert.match(await page.getByTestId("provider-test-feedback").innerText(), /连接成功.*2 个模型/);
  await page.getByTestId("save-provider").click(); await idle();
  const deepProvider = (await state()).providers.find((provider: { protocol: string }) => provider.protocol === "deepseek");
  assert.ok(deepProvider);
  await page.getByTestId("provider-list").getByRole("button", { name: "编辑 DeepSeek", exact: true }).click();
  assert.equal(await page.getByTestId("provider-protocol").inputValue(), "deepseek");
  assert.ok(!await page.getByTestId("remove-provider-key").isVisible());
  await page.getByTestId("test-provider").click(); await idle();
  assert.match(await page.getByTestId("provider-test-feedback").innerText(), /连接成功/);
  await page.locator("#cancel-provider").click();
  await tab("模型策略"); await page.getByTestId("add-policy").click();
  await page.getByTestId("policy-provider").selectOption(deepProvider.id); await idle();
  await page.getByTestId("policy-model").selectOption("deepseek-flash");
  assert.ok(!await page.getByTestId("policy-thinking-budget").isVisible());
  assert.ok(await page.getByTestId("policy-thinking-budget").isDisabled());
  assert.ok(!await page.getByTestId("policy-verbosity").isVisible());
  assert.deepEqual(await page.getByTestId("policy-reasoning-effort").evaluate(select => [...(select as HTMLSelectElement).options]
    .filter(option => !option.hidden && !option.disabled).map(option => option.value)), ["", "low", "high", "max"]);
  await page.getByTestId("policy-provider").selectOption(cheapProvider.id); await idle();
  await page.getByTestId("policy-model").selectOption("cheap-model");
  assert.ok(await page.getByTestId("policy-thinking-budget").isVisible());
  assert.ok(await page.getByTestId("policy-verbosity").isVisible());
  await page.getByTestId("policy-provider").selectOption(deepProvider.id); await idle();
  await page.getByTestId("policy-model").selectOption("deepseek-flash");
  await page.getByTestId("policy-thinking-enabled").selectOption("true");
  await page.getByTestId("policy-reasoning-effort").selectOption("max");
  await page.getByTestId("policy-max-tokens").fill("128");
  await page.getByTestId("policy-name").fill("DeepSeek 推理");
  await page.screenshot({ path: resolve(directory, "deepseek-policy.png") });
  await page.getByTestId("save-policy").click(); await idle();
  const deepPolicy = (await state()).policies.find((policy: { name: string }) => policy.name === "DeepSeek 推理");
  assert.ok(deepPolicy);
  await tab("功能使用");
  await page.getByTestId("usage-chat").selectOption(deepPolicy.id);
  await page.getByTestId("save-usage-chat").click(); await idle();
  await page.getByTestId("close-settings").click();
  await page.getByTestId("message-input").fill("使用 DeepSeek"); await page.getByTestId("send").click();
  await page.getByTestId("messages").getByText("DeepSeek 策略已生效。", { exact: true }).waitFor();
  await page.getByTestId("run-status").filter({ hasText: "已完成" }).waitFor();
  const deepCall = deepSeek.requests.find(request => request.path.endsWith("/chat/completions"));
  assert.deepEqual(deepCall?.body.thinking, { type: "enabled" });
  assert.equal(deepCall?.body.reasoning_effort, "max");
  assert.equal(deepCall?.body.max_tokens, 128);
  for (const field of ["max_completion_tokens", "thinking_token_budget", "verbosity"]) assert.equal(deepCall?.body[field], undefined);
  await openModels(); await tab("功能使用");
  await page.getByTestId("usage-chat").selectOption("");
  await page.getByTestId("save-usage-chat").click(); await idle();
  assert.doesNotMatch(await readFile(resolve(directory, "model-settings.json"), "utf8"), /deepseek-e2e-key/);

  // Save and reload the synthetic service account through the real backend and fixture catalog.
  await tab("供应商");
  await page.getByTestId("add-provider").click();
  await page.getByTestId("provider-protocol").selectOption("google-vertex");
  const credential = page.getByTestId("provider-service-account-json");
  assert.ok(await credential.isVisible());
  assert.equal(await page.getByTestId("provider-location").inputValue(), "global");
  assert.ok(!await page.getByTestId("provider-url").isVisible());
  assert.ok(!await page.getByTestId("provider-key").isVisible());
  assert.ok(!await page.locator("#provider-compatibility").isVisible());
  await credential.fill("{");
  await page.getByTestId("save-provider").click(); await idle();
  assert.match(await page.getByTestId("model-feedback").innerText(), /JSON/);
  assert.ok(!(await state()).providers.some(provider => provider.protocol === "google-vertex"));
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const serviceAccountJson = ` \n${JSON.stringify({
    type: "service_account", project_id: "alice-vertex-test",
    client_email: "fixture@alice-vertex-test.iam.gserviceaccount.com", private_key: privateKey,
    untouched: "keep me",
  }, null, 2)}\n `;
  await credential.fill(serviceAccountJson);
  mockVertexDiscovery = true;
  await page.getByTestId("test-provider").click(); await idle();
  assert.match(await testFeedback.innerText(), /连接成功.*2 个模型/);
  assert.deepEqual(vertexConnectionTests.at(-1), { protocol: "google-vertex", location: "global", serviceAccountJson });
  assert.ok(!(await state()).providers.some(provider => provider.protocol === "google-vertex"));
  failMutation = true;
  await page.getByTestId("save-provider").click(); await idle();
  assert.equal(await credential.inputValue(), serviceAccountJson, "a failed save must keep the full draft");
  await refreshFailure(() => page.getByTestId("save-provider").click(), "供应商已保存。");
  assert.equal(await credential.inputValue(), "");
  const vertex = (await state()).providers.find(provider => provider.protocol === "google-vertex");
  assert.ok(vertex);
  vertexProviderId = vertex.id;
  const modelSettingsFile = await readFile(resolve(directory, "model-settings.json"), "utf8");
  assert.doesNotMatch(modelSettingsFile, /PRIVATE KEY|serviceAccountJson|keep me/);
  const savedSettings: { providers: { id: string; secretRef?: string }[] } = JSON.parse(modelSettingsFile);
  const vertexRecord = savedSettings.providers.find(provider => provider.id === vertex.id);
  assert.ok(vertexRecord?.secretRef);
  assert.equal(await readFile(resolve(directory, "secrets", vertexRecord.secretRef), "utf8"), serviceAccountJson);
  assert.equal(vertex.projectId, "alice-vertex-test");
  assert.equal(vertex.hasServiceAccountJson, true);
  assert.ok(!Object.hasOwn(vertex, "serviceAccountJson"));

  await page.getByRole("button", { name: "编辑 Google Vertex AI (Gemini)", exact: true }).click();
  assert.equal(await page.getByTestId("provider-key-state").innerText(), "已配置");
  assert.ok(!await credential.isVisible());
  assert.ok(!await page.getByTestId("remove-provider-key").isVisible());
  await page.getByTestId("test-provider").click(); await idle();
  assert.deepEqual(vertexConnectionTests.at(-1), { protocol: "google-vertex", location: "global" });
  await page.getByTestId("replace-provider-key").click();
  assert.equal(await credential.inputValue(), "");
  await credential.fill(serviceAccountJson);
  await page.getByTestId("provider-protocol").selectOption("openai-chat");
  assert.equal(await credential.inputValue(), "");
  assert.equal(await page.getByTestId("provider-key").inputValue(), "");
  await page.locator("#cancel-provider").click();

  await tab("模型策略"); await page.getByTestId("add-policy").click();
  await page.getByTestId("policy-provider").selectOption(vertex.id); await idle();
  await page.getByTestId("policy-model").selectOption(vertexModels[0]!.id);
  for (const field of ["policy-thinking-enabled", "policy-thinking-budget", "policy-verbosity"]) {
    assert.ok(!await page.getByTestId(field).isVisible());
    assert.ok(await page.getByTestId(field).isDisabled());
  }
  const vertexEffort = page.getByTestId("policy-reasoning-effort");
  const thoughtSummaries = page.getByTestId("policy-include-thoughts");
  assert.ok(await thoughtSummaries.isVisible());
  assert.equal(await thoughtSummaries.inputValue(), "");
  assert.deepEqual(await thoughtSummaries.locator("option").allTextContents(), ["跟随服务", "开启", "关闭"]);
  await thoughtSummaries.selectOption("false");
  const safetyForm = page.getByTestId("policy-vertex-safety");
  const safetySummary = safetyForm.locator("summary");
  assert.ok(await safetySummary.isVisible());
  assert.equal(await safetyForm.getAttribute("open"), null);
  await safetySummary.click();
  assert.deepEqual(await safetyForm.locator("legend").allTextContents(), ["骚扰", "仇恨言论", "露骨色情", "危险内容"]);
  const harassment = safetyForm.getByRole("group", { name: "骚扰" });
  const dangerousContent = safetyForm.getByRole("group", { name: "危险内容" });
  const harassmentThreshold = harassment.getByLabel("拦截阈值");
  const harassmentMethod = harassment.getByLabel("评分方式");
  const dangerousThreshold = dangerousContent.getByLabel("拦截阈值");
  assert.equal(await harassmentThreshold.inputValue(), "");
  assert.ok(await harassmentMethod.isDisabled());
  await harassmentThreshold.selectOption("BLOCK_ONLY_HIGH");
  await harassmentMethod.selectOption("SEVERITY");
  await dangerousThreshold.selectOption("BLOCK_MEDIUM_AND_ABOVE");
  const visibleEfforts = () => vertexEffort.evaluate((select: HTMLSelectElement) =>
    [...select.options].filter(option => !option.hidden && !option.disabled).map(option => option.value));
  assert.ok(await vertexEffort.isVisible());
  assert.deepEqual(await visibleEfforts(), ["", "low", "medium", "high", "xhigh"]);
  await vertexEffort.selectOption("xhigh");
  await page.getByTestId("policy-model").selectOption("gemini-4-argon");
  assert.deepEqual(await visibleEfforts(), ["", "low", "medium", "high"]);
  assert.equal(await vertexEffort.inputValue(), "");
  assert.equal(await thoughtSummaries.inputValue(), "false");
  assert.equal(await harassmentThreshold.inputValue(), "BLOCK_ONLY_HIGH");
  await page.getByTestId("policy-model").selectOption("gemini-4-neon");
  await vertexEffort.selectOption("xhigh");
  await page.getByTestId("policy-name").fill("Gemini 4 深度思考");
  failMutation = true;
  await page.getByTestId("save-policy").click(); await idle();
  assert.match(await page.getByTestId("model-feedback").textContent() ?? "", /503/);
  assert.equal(await vertexEffort.inputValue(), "xhigh");
  assert.equal(await thoughtSummaries.inputValue(), "false");
  assert.equal(await harassmentMethod.inputValue(), "SEVERITY");
  assert.ok(await page.getByTestId("policy-max-tokens").isVisible());
  await page.getByTestId("save-policy").click(); await idle();
  await page.getByTestId("policy-form").waitFor({ state: "hidden" });
  const vertexPolicy = (await state()).policies.find(policy => policy.providerId === vertex.id);
  assert.ok(vertexPolicy);
  assert.deepEqual(vertexPolicy.parameters.vertexSafetySettings, [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH", method: "SEVERITY" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  ]);
  assert.match(await page.getByTestId("policy-list").innerText(), /内容安全过滤.*骚扰.*危险内容/);

  const editVertexPolicy = page.getByRole("button", { name: "编辑策略 Gemini 4 深度思考", exact: true });
  await editVertexPolicy.click(); await idle();
  assert.equal(await safetyForm.getAttribute("open"), null);
  await safetySummary.click();
  assert.equal(await harassmentThreshold.inputValue(), "BLOCK_ONLY_HIGH");
  assert.equal(await harassmentMethod.inputValue(), "SEVERITY");
  assert.equal(await dangerousThreshold.inputValue(), "BLOCK_MEDIUM_AND_ABOVE");
  assert.equal(await dangerousContent.getByLabel("评分方式").inputValue(), "");
  await harassmentThreshold.selectOption("");
  assert.ok(await harassmentMethod.isDisabled());
  assert.equal(await harassmentMethod.inputValue(), "");
  await dangerousThreshold.selectOption("");
  await page.getByTestId("save-policy").click(); await idle();
  await page.getByTestId("policy-form").waitFor({ state: "hidden" });
  assert.deepEqual((await state()).policies.find(policy => policy.id === vertexPolicy.id)?.parameters,
    { reasoningEffort: "xhigh", includeThoughts: false });

  await editVertexPolicy.click(); await idle();
  await safetySummary.click();
  await harassmentThreshold.selectOption("BLOCK_LOW_AND_ABOVE");
  await page.getByTestId("policy-provider").selectOption(deepProvider.id); await idle();
  await page.getByTestId("policy-model").selectOption("deepseek-v4-pro");
  assert.ok(!await thoughtSummaries.isVisible());
  assert.ok(await thoughtSummaries.isDisabled());
  assert.ok(!await safetyForm.isVisible());
  assert.ok(await safetyForm.locator("select").first().isDisabled());
  await page.getByTestId("policy-provider").selectOption(vertex.id); await idle();
  await page.getByTestId("policy-model").selectOption(vertexModels[0]!.id);
  assert.equal(await thoughtSummaries.inputValue(), "");
  await safetySummary.click();
  assert.equal(await harassmentThreshold.inputValue(), "");
  await page.locator("#cancel-policy").click();

  await application.close(); await backend.stop();
  const restarted = await startBackend();
  const restoredClient = new BackendClient({ baseUrl: restarted.baseUrl, token });
  t.after(() => restoredClient.close());
  assert.equal((await restoredClient.connect()).status, "connected");
  assert.deepEqual(await restoredClient.developerSettings(), { clientSessionTimeoutSeconds: 45 });
  const restored = await restoredClient.modelSettings();
  assert.equal(restored.providers.length, 3); assert.equal(restored.policies.length, 3);
  assert.deepEqual(restored.providers.find(provider => provider.id === vertex.id), vertex);
  assert.deepEqual(restored.policies.find(policy => policy.id === vertexPolicy.id)?.parameters,
    { reasoningEffort: "xhigh", includeThoughts: false });
  assert.equal(restored.providers.find(provider => provider.id === deepProvider.id)?.protocol, "deepseek");
  assert.equal(restored.policies.find(policy => policy.id === deepPolicy.id)?.parameters.reasoningEffort, "max");
  assert.equal(restored.usages.find((usage: { usage: string }) => usage.usage === "chat")?.primaryPolicyId, null);
  assert.equal(restored.usages.find((usage: { usage: string }) => usage.usage === "default")?.primaryPolicyId, title.id);
  assert.equal((await restoredClient.info()).chatPolicy?.id, title.id);
  assert.deepEqual(errors, []);
});
