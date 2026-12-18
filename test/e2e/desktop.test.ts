import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron, type Page } from "playwright";
import { verifyRequestViewer } from "./request-viewer.ts";
import { ProviderRegistry, ProviderError, type LlmProvider, type CompletionRequest, type RequestOptions, type CompletionResult, type ProviderEvent } from "../../src/provider/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { createBackendTimeTool } from "../../src/tools/index.ts";
import { FileCompressionSettingsStore, openSqliteStorage } from "../../src/storage/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { memoryModelConfiguration, configureChat } from "../backend/model-fixture.ts";
import { mockContext } from "../backend/context-fixture.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { scheduledChatAdapter } from "../../src/backend/scheduled-chat.ts";
import { ScheduledTaskService } from "../../src/scheduled-tasks/index.ts";
import { API_VERSION, MAX_MESSAGE_TEXT_BYTES, type ConversationDetail } from "../../src/api/contracts.ts";

const exampleCode = `const 中文 = '<tag> & "value"';\nconsole.log('${"long-code-".repeat(22)}');\n`;
const oversizedMessage = "长".repeat(Math.floor(MAX_MESSAGE_TEXT_BYTES / Buffer.byteLength("长")) + 1);
const toolPreview = ["正在读取后端时间。", "", "| 宽内容 |\n| --- |\n| " + "preview-column-".repeat(40) + " |", "", "```typescript\n" + exampleCode + "```"].join("\n");
const formattedAnswer = [
  "后端时间已读取，今天剩余时间已计算。", "", "## 计算结果", "",
  "中文段落第一行。\n第二行包含 **重点**、*说明*、~~旧值~~ 和 `inline()`。", "",
  "1. 查询时间\n   - 计算剩余时间\n2. 汇总结果", "", "> 以工具返回为准。", "",
  "| 项目 | 结果 |\n| :--- | ---: |\n| 当前时间 | 已确认 |\n| 宽内容 | " + "table-column-".repeat(40) + " |", "",
  "```typescript\n" + exampleCode + "```", "",
  "[**网页链接**](https://example.com/a?x=1&y=2) 和 [危险链接](javascript:alert%281%29)", "",
  "![示例图片](https://example.com/picture.png)", "",
  '[实体参数](https://example.com/?a=1&amp;b=2 "A &amp; B")', "",
  "<https://example.com/literal?a=1&amp;b=2>", "",
  "[实体协议](&#104;ttps://example.com/entity) 和 [实体危险](&#106;avascript:alert%281%29)", "",
  "![A &amp; B](https://example.com/image.png?a=1&amp;b=2)", "",
  "[![徽章](https://example.com/badge.png)](https://example.com/project)", "",
  '<img src="https://example.com/remote.png" onerror="window.markdownExecuted=true">', "",
  "<script>window.markdownExecuted=true</script>",
].join("\n");

async function assertMessageTime(page: Page, role: "user" | "assistant", timestamp: number | undefined) {
  assert.ok(timestamp !== undefined);
  const time = page.locator(`.message.${role} > .message-label > time`);
  await time.waitFor({ state: "visible" });
  const date = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(pad).join("/");
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
  assert.equal(await time.innerText(), `${day} ${clock}`);
  assert.equal(await time.getAttribute("datetime"), date.toISOString());
}

// Explicit desktop test: launches a real Electron window against a real API and Pi loop.
// The model is simulated so verification has no external costs or model randomness.
test("Electron connects, chats through a Pi tool loop, cancels, and restores history", { timeout: 90_000 }, async t => {
  const temp = resolve("tmp/e2e", randomUUID());
  await mkdir(temp, { recursive: true });
  const registry = new ProviderRegistry([]);
  let calls = 0;
  const systemPrompts: string[] = [];
  const userPrompts: string[][] = [];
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
      options?.onHttpRequest?.({ method: "POST", url: "http://127.0.0.1/v1/chat/completions", body: JSON.stringify(request) });
      systemPrompts.push(request.messages.flatMap(message => message.role === "system" ? [message.content] : []).join("\n"));
      userPrompts.push(request.messages.flatMap(message => message.role === "user" && typeof message.content === "string" ? [message.content] : []));
      yield { type: "start" };
      const last = request.messages.at(-1);
      const slow = last?.role === "user" && typeof last.content === "string" && last.content.includes("慢");
      if (slow) {
        yield { type: "text-delta", index: 0, text: "```typescript\n" };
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
      const reasoning = toolCount === 0 ? "先**查询后端时间**。" : toolCount === 1 ? "已取得时间，再次确认。" : "根据结果计算剩余时间。";
      yield { type: "reasoning-delta", index: 0, text: reasoning };
      const content: CompletionResult["message"]["content"] = [{ type: "reasoning", text: reasoning }];
      if (final) {
        const lead = "后端时间已读取，";
        const split = formattedAnswer.indexOf("重点");
        const before = formattedAnswer.slice(0, split);
        const after = formattedAnswer.slice(split);
        yield { type: "text-delta", index: 1, text: lead };
        if (!answerPaused) { answerPaused = true; answerStarted.resolve(); await answerGate.promise; }
        yield { type: "text-delta", index: 1, text: before.slice(lead.length) };
        yield { type: "text-delta", index: 2, text: after };
        content.push({ type: "text", text: before }, { type: "text", text: after, signature: "c2lnbmVk" });
      } else {
        if (toolCount === 0) content.push({ type: "text", text: toolPreview });
        content.push({ type: "tool-call", id: `time-${calls}`, name: "get_backend_time", arguments: {} });
      }
      const turn = toolCount + 1;
      const result: CompletionResult = {
        providerId: this.id, model: request.model, finishReason: final ? "stop" : "tool-calls",
        message: { role: "assistant", content },
        // Omit the first persistent-chat send to exercise a partial task total.
        ...(calls !== 4 && { usage: {
          inputTokens: turn * 1000, outputTokens: turn * 100, totalTokens: turn * 1100,
          cachedInputTokens: toolCount * 1000, reasoningTokens: turn * 10,
        } }),
      };
      yield { type: "done", result };
    },
  };
  registry.registerAdapter({ protocol: "openai-chat", create: config => ({ ...provider, id: config.id }) });
  const { models } = await memoryModelConfiguration(registry);
  const { provider: configuredProvider } = await configureChat(models);
  const persistentChatPolicy = await models.savePolicy({ name: "常驻助手", providerId: configuredProvider.id, model: "test-model", parameters: {} });
  await models.setUsage("persistent-chat", { primaryPolicyId: persistentChatPolicy.id });
  const storage = openSqliteStorage(resolve(temp, "test.sqlite"));
  const clock = createBackendTimeTool();
  const tools = [{ ...clock, execute: async (args: Parameters<typeof clock.execute>[0], signal: AbortSignal) => {
    if (!toolPaused) { toolPaused = true; await toolGate.promise; }
    return clock.execute(args, signal);
  } }];
  const runtime = createPiRuntime();
  const context = await mockContext(storage.contextCatalog, tools);
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  let schedulerClock = Date.UTC(2031, 11, 4);
  const schedulerNow = () => schedulerClock;
  const scheduledTasks = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(service, persistentChat), now: schedulerNow });
  const missedPlan = scheduledTasks.savePlan({ name: "错过的脚本", action: { kind: "script", path: process.execPath },
    schedule: { kind: "once", at: schedulerNow() + 1_000, timezone: "Asia/Shanghai" } });
  scheduledTasks.savePlan({ name: "稍后的脚本", action: { kind: "script", path: process.execPath },
    schedule: { kind: "once", at: schedulerNow() + 3_600_000, timezone: "Asia/Shanghai" } });
  const oldTime = schedulerNow() - 100_000;
  for (let index = 0; index < 20; index++) {
    const createdAt = oldTime + index;
    const failed = index === 0;
    storage.scheduledTasks.addRun({ id: randomUUID(), planId: missedPlan.id, planName: failed ? "较早失败的脚本" : "较早完成的脚本",
      action: missedPlan.action, status: failed ? "failed" : "completed", scheduledAt: createdAt, createdAt, startedAt: createdAt,
      finishedAt: createdAt, retryOfRunId: null, chatScope: null, chatRunId: null, scriptResult: null, failureSeenAt: null,
      reason: failed ? { code: "script-exit", message: "测试脚本失败。" } : null });
  }
  schedulerClock += 2_000;
  scheduledTasks.start();
  const token = randomUUID() + randomUUID();
  const compressionSettings = new FileCompressionSettingsStore(resolve(temp, "compression-settings.json"));
  const server = createBackendServer({ token, service, persistentChat, models, context, scheduledTasks, compressionSettings });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => {
    await Promise.all([service.stop(), persistentChat.stop(), scheduledTasks.stop()]); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    storage.close();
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
  let remoteRequests = 0;
  page.on("request", request => { if (request.url().startsWith("https://example.com/")) remoteRequests++; });
  const connect = async () => {
    await page.getByTestId("access-token").fill(token);
    await page.getByTestId("connect").click();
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
  const statusBar = () => page.getByTestId("context-status");
  const checkUsage = async (count: string, rate: string) => {
    await page.getByTestId("context-count").filter({ hasText: count }).waitFor();
    assert.equal(await page.getByTestId("context-cache-rate").innerText(), rate);
  };
  await checkUsage("0K / 128K", "—");
  assert.equal(await page.locator("#conversation-title").innerText(), "新对话");
  assert.equal(await page.getByTestId("messages").innerText(), "✳");
  assert.equal(await page.getByTestId("message-input").getAttribute("placeholder"), "输入消息…");
  assert.ok(await page.getByRole("button", { name: "设置", exact: true }).isVisible());
  assert.ok(!await page.locator("#connection-description").isVisible());
  assert.equal(await page.locator(".composer-top, .eyebrow, #run-status").count(), 0);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-new-chat.png") });
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  const saved = await readFile(resolve(temp, "desktop/connection.json"), "utf8");
  assert.ok(!saved.includes(token));
  assert.deepEqual(Object.keys(JSON.parse(saved)), ["baseUrl", "encryptedToken"]);
  assert.equal(await page.getByTestId("access-token").inputValue(), "");
  const sidebar = () => page.getByRole("complementary", { name: "右侧栏", exact: true });
  const sidebarTools = () => page.getByRole("navigation", { name: "右侧工具", exact: true });
  const sidebarButton = (name: string) => sidebarTools().getByRole("button", { name, exact: true });
  const scheduleButton = sidebarButton("定时任务");
  const schedulePane = page.getByRole("region", { name: "定时任务", exact: true });
  const scheduleSidebarDot = page.locator("#scheduled-task-sidebar-dot");
  const scheduleRunsDot = page.locator("#scheduled-task-runs-dot");
  assert.ok(!await sidebar().isVisible());
  assert.equal(await page.getByText("你的后端 · 你的数据", { exact: true }).count(), 0);
  await scheduleSidebarDot.waitFor({ state: "visible" });
  await scheduleButton.press("Enter");
  const upcomingTab = schedulePane.getByRole("tab", { name: "即将执行" });
  await schedulePane.getByRole("heading", { name: "稍后的脚本" }).waitFor();
  assert.match(await schedulePane.locator(".scheduled-countdown").innerText(), /分/);
  assert.ok(await scheduleRunsDot.isVisible());
  await upcomingTab.press("ArrowRight");
  const runPanel = schedulePane.getByRole("tabpanel", { name: "执行记录" });
  const missedRow = runPanel.locator("article").filter({ has: page.getByRole("heading", { name: "错过的脚本" }) });
  await missedRow.getByText("后端启动时原定触发时间已过。", { exact: true }).waitFor();
  assert.equal(await missedRow.getAttribute("data-failed"), "true");
  assert.ok(await scheduleRunsDot.isVisible());
  await runPanel.getByRole("button", { name: "下一页" }).click();
  await runPanel.getByRole("heading", { name: "较早失败的脚本" }).waitFor();
  await scheduleSidebarDot.waitFor({ state: "hidden" });
  assert.ok(!await scheduleRunsDot.isVisible());
  await runPanel.getByRole("button", { name: "上一页" }).click();
  await missedRow.getByRole("button", { name: "补发", exact: true }).click();
  const retried = missedRow.filter({ hasText: "补发 ·" });
  await retried.getByText("成功", { exact: true }).waitFor();
  await retried.getByRole("button", { name: "查看 错过的脚本 的执行详情" }).click();
  const runDialog = page.getByRole("dialog", { name: "执行详情" });
  await runDialog.getByRole("button", { name: "查看原记录" }).click();
  await runDialog.getByText("后端启动时原定触发时间已过。", { exact: true }).waitFor();
  await runDialog.getByRole("button", { name: "关闭" }).click();

  await schedulePane.getByRole("tab", { name: "定时规则" }).click();
  const planPanel = schedulePane.getByRole("tabpanel", { name: "定时规则" });
  await planPanel.getByRole("button", { name: "新建规则" }).click();
  const planDialog = page.getByRole("dialog", { name: "新建定时规则" });
  await planDialog.getByLabel("规则名称").fill("每日生成摘要");
  await planDialog.getByLabel("触发方式").selectOption("cron");
  await planDialog.getByLabel("Cron 表达式").fill("0 9 * * *");
  await planDialog.getByLabel("时区", { exact: true }).fill("Asia/Shanghai");
  await planDialog.getByLabel("执行类型").selectOption("llm");
  const instruction = planDialog.getByLabel("指令");
  const savePlan = planDialog.getByRole("button", { name: "保存规则" });
  await instruction.fill(oversizedMessage);
  await savePlan.click();
  await planDialog.getByRole("status").filter({ hasText: "256 KiB" }).waitFor();
  const longInstruction = "生成一份摘要\n" + "资料".repeat(24_000);
  await instruction.fill(longInstruction);
  await savePlan.click();
  await planDialog.waitFor({ state: "hidden" });
  await planPanel.getByRole("combobox", { name: "按执行类型筛选" }).selectOption("llm");
  await planPanel.getByRole("heading", { name: "每日生成摘要" }).waitFor();
  assert.equal(await planPanel.getByRole("heading", { name: "稍后的脚本" }).count(), 0);
  await planPanel.getByRole("button", { name: "暂停", exact: true }).click();
  await planPanel.locator("article").getByText("已暂停", { exact: true }).waitFor();
  assert.equal(await scheduleButton.getAttribute("aria-expanded"), "true");
  assert.equal(await sidebar().evaluate(panel => getComputedStyle(panel).position), "static");
  await scheduleButton.click();
  assert.ok(!await sidebar().isVisible());
  assert.ok(await scheduleButton.isVisible());
  await sidebarButton("展开侧栏").click();
  assert.ok(await schedulePane.isVisible());
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(960, 760));
  await page.waitForFunction(() => matchMedia("(width <= 1100px)").matches);
  assert.equal(await sidebar().evaluate(panel => getComputedStyle(panel).position), "absolute");
  await scheduleButton.press("Escape");
  assert.ok(!await sidebar().isVisible());
  assert.ok(await scheduleButton.evaluate(button => button === document.activeElement));
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1180, 820));
  await page.waitForFunction(() => matchMedia("(width > 1100px)").matches);

  const contextDrawer = () => page.getByRole("region", { name: "组装规则", exact: true });
  const rulesUsage = () => contextDrawer().getByRole("combobox", { name: "规则用途", exact: true });
  const contextOption = (name: string) => contextDrawer().getByRole("checkbox", { name, exact: true });
  const contextGroups = ["系统提示词", "会话历史", "用户消息前置", "可用工具"] as const;
  const contextGroup = (name: typeof contextGroups[number]) => contextDrawer().getByRole("group", { name, exact: true });
  const automaticHelp = contextDrawer().getByRole("button", { name: "自动包含", exact: true });
  const automaticTip = contextDrawer().getByRole("tooltip", { includeHidden: true });
  const overallPreview = contextDrawer().getByRole("button", { name: "整体预览", exact: true });
  const overallDialog = page.getByRole("dialog", { name: "整体预览", exact: true });
  const previewRules = overallDialog.getByRole("tablist", { name: "组装内容", exact: true });
  const previewTab = (name: string) => previewRules.getByRole("tab", { name, exact: true });
  const rulePreview = (name: string) => contextDrawer().getByRole("button", { name: `预览${name}`, exact: true });
  const contextChoices = () => contextDrawer().locator("#context-choices").textContent();
  const systemPromptOrder = () => contextGroup("系统提示词").getByRole("checkbox").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value));
  const inputSource = () => contextGroup("用户消息前置").getByRole("checkbox", { name: "输入来源", exact: true });
  const messageTime = () => contextGroup("用户消息前置").getByRole("combobox", { name: "消息时间", exact: true });
  const saveContext = async () => {
    await page.getByTestId("save-context-profile").click();
    await page.getByTestId("context-profile-feedback").filter({ hasText: "已保存" }).waitFor();
  };
  await sidebarButton("组装规则").click();
  assert.deepEqual(await rulesUsage().locator("option").allTextContents(), ["所有普通对话", "常驻对话", "定时任务（LLM 对话）"]);
  assert.equal(await rulesUsage().inputValue(), "session-chat");
  const headerHeights = await page.locator(".main-header, .workspace-tools-heading, #context-pane > header")
    .evaluateAll(headers => headers.map(header => header.getBoundingClientRect().height));
  assert.deepEqual(headerHeights, [64, 64, 64]);
  assert.ok(!await automaticTip.isVisible());
  await automaticHelp.hover();
  assert.equal(await automaticTip.locator("p").innerText(), "本次输入。调用工具后，续轮会带上本次任务的工具请求和结果。");
  await automaticTip.hover();
  assert.ok(await automaticTip.isVisible());
  await rulesUsage().hover();
  assert.ok(!await automaticTip.isVisible());
  await rulesUsage().focus();
  await page.keyboard.press("Tab");
  assert.ok(await automaticHelp.evaluate(button => button === document.activeElement));
  assert.ok(await automaticTip.isVisible());
  await page.keyboard.press("Shift+Tab");
  assert.ok(!await automaticTip.isVisible());
  assert.equal(await contextDrawer().getByText(/设置 → 模型服务/).count(), 0);
  await contextOption("基础系统提示").waitFor();
  assert.deepEqual(await contextDrawer().locator("legend").allTextContents(), contextGroups);
  assert.deepEqual(await systemPromptOrder(), ["rule.system-prompt"]);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-context-sidebar.png") });
  assert.equal(await contextDrawer().locator("#context-choices label small").count(), 0);
  assert.equal(await inputSource().inputValue(), "rule.input-source");
  assert.ok(await inputSource().isChecked());
  await page.getByTestId("message-input").fill(oversizedMessage);
  await page.getByTestId("send").click();
  await page.getByTestId("error").filter({ hasText: "256 KiB" }).waitFor();
  await rulePreview("基础系统提示").click();
  const promptDialog = page.getByRole("dialog", { name: "基础系统提示预览", exact: true });
  await promptDialog.getByText("你是用户的私人助理。请用中文简洁回答。", { exact: true }).waitFor();
  assert.deepEqual(await promptDialog.getByRole("heading").allTextContents(), ["基础系统提示预览"]);
  assert.equal(await promptDialog.getByRole("tablist").count(), 0);
  assert.equal(await promptDialog.getByRole("status").count(), 0);
  await promptDialog.getByRole("button", { name: "关闭", exact: true }).click();
  for (const [name, expected] of [
    ["会话历史", /打开目标普通对话后可预览/],
    ["输入来源", /当前条件下没有可加入的内容/],
    ["消息时间", /当前配置已关闭/],
    ["查询时间", /"name": "get_backend_time"/],
  ] as const) {
    await rulePreview(name).click();
    const dialog = page.getByRole("dialog", { name: `${name}预览`, exact: true });
    await dialog.getByText(expected).waitFor();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  }
  await overallPreview.click();
  await overallDialog.getByRole("status").filter({ hasText: "草稿超出了发送上限" }).waitFor();
  const limitedAssembly = overallDialog.getByRole("tabpanel", { name: "整体组装", exact: true });
  assert.ok(await limitedAssembly.getByRole("region", { name: "基础系统提示", exact: true }).isVisible());
  assert.equal(await limitedAssembly.getByRole("region", { name: "用户消息", exact: true }).count(), 0);
  await overallDialog.getByRole("button", { name: "关闭", exact: true }).click();
  assert.equal(await page.getByTestId("message-input").inputValue(), oversizedMessage);
  assert.equal(service.listConversations().length, 0);
  assert.equal(calls, 0);
  const sharedContextChoices = await contextChoices();
  await rulesUsage().selectOption("persistent-chat");
  await contextOption("基础系统提示").waitFor();
  assert.equal(await contextChoices(), sharedContextChoices);
  assert.ok(await inputSource().isChecked());
  await rulesUsage().selectOption("scheduled-task");
  await contextOption("基础系统提示").waitFor();
  assert.equal(await contextChoices(), sharedContextChoices);
  assert.equal(await rulesUsage().inputValue(), "scheduled-task");
  assert.ok(await automaticHelp.isVisible());
  assert.ok(await inputSource().isChecked());
  assert.ok(!await contextOption("查询时间").isChecked());
  await rulePreview("输入来源").click();
  const sourceDialog = page.getByRole("dialog", { name: "输入来源预览", exact: true });
  await sourceDialog.getByRole("status").filter({ hasText: "选择定时计划后可预览。" }).waitFor();
  assert.ok(await sourceDialog.getByRole("combobox", { name: "定时计划", exact: true }).isVisible());
  await sourceDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await overallPreview.click();
  const previewPlan = overallDialog.getByRole("combobox", { name: "定时计划", exact: true });
  await previewTab("输入来源").getByText("选择定时计划后可预览。", { exact: true }).waitFor();
  assert.ok(await previewTab("输入来源").isDisabled());
  await previewPlan.selectOption({ label: "每日生成摘要" });
  const scheduledMessage = overallDialog.getByRole("region", { name: "用户消息", exact: true }).locator("pre");
  await scheduledMessage.waitFor();
  assert.equal(await scheduledMessage.textContent(), longInstruction);
  await overallDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await contextOption("基础系统提示").uncheck();
  await contextOption("会话历史").uncheck();
  await inputSource().uncheck();
  await messageTime().selectOption({ label: "永久" });
  await contextOption("查询时间").check();
  await saveContext();
  assert.deepEqual(context.profile("scheduled-task").items, {
    "rule.system-prompt": false,
    "rule.input-source": false, "rule.message-time": 2, "tool.backend-time": true,
  });
  await rulesUsage().selectOption("session-chat");
  await contextOption("基础系统提示").waitFor();
  assert.ok(await inputSource().isChecked());
  assert.ok(await contextGroup("可用工具").getByRole("checkbox", { name: "查询时间" }).isVisible());
  assert.deepEqual(await messageTime().locator("option").allTextContents(), [
    "关", "临时", "永久", "间隔超过 30 分钟时临时注入", "间隔超过 30 分钟时永久注入",
  ]);
  assert.equal(await messageTime().inputValue(), "0");
  for (const name of ["基础系统提示", "会话历史", "查询时间"]) {
    assert.ok(await contextOption(name).isChecked(), `${name} 应默认启用`);
  }
  assert.equal(await contextOption("注入当前时间").count(), 0);
  await contextOption("基础系统提示").uncheck();
  await contextOption("会话历史").uncheck();
  await messageTime().selectOption({ label: "临时" });
  const savedBeforePreview = context.profile("session-chat");
  const draftText = "预览草稿 <em>原文</em>";
  await page.getByTestId("message-input").fill(draftText);
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620));
  await page.waitForFunction(() => innerWidth === 840);
  await overallPreview.click();
  await overallDialog.getByText("按未保存的配置预览，保存后生效。", { exact: true }).waitFor();
  const assemblyPanel = overallDialog.getByRole("tabpanel", { name: "整体组装", exact: true });
  const ruleListBounds = await previewRules.boundingBox();
  const assemblyBounds = await assemblyPanel.boundingBox();
  assert.ok(ruleListBounds && assemblyBounds && ruleListBounds.x + ruleListBounds.width <= assemblyBounds.x);
  assert.equal(await previewTab("整体组装").getAttribute("aria-selected"), "true");
  assert.ok(await previewTab("基础系统提示").isDisabled());
  assert.ok(await previewTab("会话历史").isDisabled());
  assert.ok(await previewTab("输入来源").isDisabled());
  assert.equal(await assemblyPanel.getByRole("region", { name: "基础系统提示", exact: true }).count(), 0);
  assert.equal(await previewTab("工具使用说明").count(), 0);
  await assemblyPanel.getByRole("region", { name: "查询时间", exact: true }).getByText(/"name": "get_backend_time"/).waitFor();
  await assemblyPanel.getByRole("region", { name: "消息时间", exact: true }).getByText(/"timestamp":/).waitFor();
  const assembledUser = assemblyPanel.getByRole("region", { name: "用户消息", exact: true });
  assert.match(await assembledUser.innerText(), /【系统注入】[\s\S]*"timestamp":[\s\S]*【输入内容】\s*预览草稿 <em>原文<\/em>/);
  assert.equal(await assembledUser.locator("em").count(), 0);
  await previewTab("查询时间").click();
  const toolPanel = overallDialog.getByRole("tabpanel", { name: "查询时间", exact: true });
  assert.match(await toolPanel.locator("pre").innerText(), /get_backend_time/);
  assert.equal(await previewTab("查询时间").getAttribute("aria-selected"), "true");
  assert.equal(await previewTab("消息时间").getAttribute("aria-selected"), "false");
  assert.equal(await assembledUser.count(), 0);
  await previewTab("查询时间").press("ArrowUp");
  const timePanel = overallDialog.getByRole("tabpanel", { name: "消息时间", exact: true });
  assert.match(await timePanel.locator("pre").innerText(), /"timestamp":/);
  assert.equal(await previewTab("消息时间").getAttribute("aria-selected"), "true");
  await previewTab("消息时间").press("Home");
  await assembledUser.getByText(/预览草稿/).waitFor();
  await overallDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await overallDialog.waitFor({ state: "hidden" });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820));
  await page.waitForFunction(() => innerWidth === 1180);

  await rulePreview("会话历史").click();
  const disabledHistoryDialog = page.getByRole("dialog", { name: "会话历史预览", exact: true });
  await disabledHistoryDialog.getByRole("status").filter({ hasText: "当前配置已关闭" }).waitFor();
  assert.equal(await disabledHistoryDialog.locator("pre").count(), 0);
  await disabledHistoryDialog.getByRole("button", { name: "关闭", exact: true }).click();

  await rulePreview("消息时间").click();
  const singleDialog = page.getByRole("dialog", { name: "消息时间预览", exact: true });
  await singleDialog.getByRole("region", { name: "消息时间", exact: true }).getByText(/"timestamp":/).waitFor();
  assert.equal(await singleDialog.getByRole("region", { name: "查询时间", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await singleDialog.waitFor({ state: "hidden" });
  assert.ok(await contextDrawer().isVisible());
  assert.equal(await messageTime().inputValue(), "1");
  assert.deepEqual(context.profile("session-chat"), savedBeforePreview);
  assert.equal(calls, 0);
  await saveContext();
  assert.deepEqual(context.profile("session-chat"), {
    usage: "session-chat", history: { enabled: false, userImages: 3, toolImages: 1 },
    items: { "rule.system-prompt": false,
      "rule.input-source": true, "rule.message-time": 1, "tool.backend-time": true },
  });
  await sidebarButton("收起侧栏").click();
  await page.getByTestId("message-input").fill("读取后端当前时间，计算今天还剩多久");
  await page.getByTestId("send").click();
  const timePrefix = () => page.locator(".message.user .message-prefix").first();
  const timeSummary = () => timePrefix().locator("summary");
  await timeSummary().filter({ hasText: "前置 · 消息时间" }).waitFor();
  assert.equal(await timePrefix().getAttribute("open"), null);
  await timeSummary().press("Enter");
  await timePrefix().locator("small").filter({ hasText: "临时" }).waitFor();
  assert.equal(await timeSummary().innerText(), "前置");
  assert.equal(await page.locator(".user-bubble > .message-prefix + .message-body").innerText(), "读取后端当前时间，计算今天还剩多久");
  const timedRun = service.conversation(service.listConversations()[0]!.id).runs[0]!;
  const originalTimestamp = { timestamp: new Date(timedRun.createdAt).toISOString() };
  assert.deepEqual(JSON.parse(await timePrefix().locator("pre").innerText()), originalTimestamp);
  const contentOrder = () => page.locator(".message.assistant").last().evaluate(article =>
    Array.from(article.children).flatMap(child => child.classList.contains("reasoning") ? ["reasoning"]
      : child.classList.contains("tool-section") ? ["tool"] : child.classList.contains("message-body") ? ["text"] : []));
  await page.locator(".tool-card.running").waitFor({ state: "visible" });
  await checkUsage("1.1K / 128K", "0%");
  const runUsage = () => page.locator(".message.assistant > .run-usage");
  assert.equal(await runUsage().count(), 0);
  await assertMessageTime(page, "user", timedRun.createdAt);
  await assertMessageTime(page, "assistant", service.conversation(timedRun.conversationId).runs[0]!.messageCreatedAt);
  assert.deepEqual(await contentOrder(), ["reasoning", "text", "tool"]);
  assert.match(await page.locator(".message.assistant > .run-progress").innerText(), /正在使用工具：读取后端时间/);
  assert.ok(!await page.getByTestId("messages").getByText("正在准备回答…", { exact: true }).isVisible());
  await page.locator(".message.assistant .reasoning summary").first().click();
  await page.locator(".message.assistant .tool-section summary").first().click();
  await page.locator(".message.assistant .tool-section summary").first().click();
  const preservedBody = await page.locator(".message-body.markdown-body").first().elementHandle();
  assert.ok(preservedBody);
  const readingState = await preservedBody.evaluate(body => {
    body.querySelector("button")!.focus();
    const table = body.querySelector(".markdown-table")!;
    const code = body.querySelector("pre")!;
    table.scrollLeft = 120; code.scrollLeft = 120;
    document.getElementById("messages")!.scrollTop = 0;
    return { table: table.scrollLeft, code: code.scrollLeft };
  });
  assert.deepEqual(readingState, { table: 120, code: 120 });
  toolGate.resolve();
  await answerStarted.promise;
  await checkUsage("2.2K / 128K", "50%");
  await page.locator(".message.assistant > .run-progress").filter({ hasText: "思考中" }).waitFor();
  assert.equal(await page.getByTestId("messages").getByText("后端时间已读取，", { exact: true }).count(), 0);
  assert.deepEqual(await contentOrder(), ["reasoning", "text", "tool", "reasoning", "tool"]);
  assert.deepEqual(await preservedBody.evaluate(body => ({
    connected: body.isConnected,
    table: body.querySelector(".markdown-table")!.scrollLeft,
    code: body.querySelector("pre")!.scrollLeft,
    focused: document.activeElement === body.querySelector("button"),
    top: document.getElementById("messages")!.scrollTop,
  })), { connected: true, table: 120, code: 120, focused: true, top: 0 });
  const expectedOrder = ["reasoning", "text", "tool", "reasoning", "tool", "reasoning", "text"];
  assert.ok(await page.locator(".message.assistant .reasoning").first().evaluate(details => (details as HTMLDetailsElement).open));
  assert.ok(await page.locator(".message.assistant .tool-section").first().evaluate(details => (details as HTMLDetailsElement).open));
  await page.locator(".message.assistant .tool-section summary").first().click();
  assert.equal(await runUsage().count(), 0);
  await sidebarButton("请求记录").click();
  const requestPane = page.getByRole("region", { name: "请求记录", exact: true });
  await requestPane.locator(".request-group > summary").click();
  await requestPane.getByRole("button", { name: /^第 3 轮.*请求中/ }).click();
  await page.locator("#request-status").filter({ hasText: "请求中" }).waitFor();
  await page.locator(".request-message").first().waitFor();
  assert.equal(await page.locator("#request-usage").count(), 0);
  await page.getByRole("tab", { name: "组装详情" }).click();
  const breakdown = page.locator(".assembly-breakdown");
  assert.equal(await breakdown.locator("tbody tr").count(), 5);
  assert.equal(await breakdown.locator("tfoot td").first().innerText(), "—");
  assert.equal(await breakdown.locator("tfoot td").last().innerText(), "100%");
  const inputLink = breakdown.getByRole("button", { name: /本次输入/ });
  await inputLink.focus();
  assert.deepEqual(await page.locator("#request-usage dd").allTextContents(), Array(6).fill("—"));
  answerGate.resolve();
  await page.locator("#request-status").filter({ hasText: "已完成" }).waitFor();
  assert.equal(await page.locator("#request-usage dd").first().innerText(), "3,000");
  assert.equal(await breakdown.locator("tfoot td").first().innerText(), "3,000");
  assert.ok(await inputLink.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Escape");
  await sidebarButton("收起侧栏").click();
  await runUsage().waitFor();
  assert.equal(await page.locator(".message.assistant > :is(.run-progress, .run-notice)").count(), 0);
  await checkUsage("3.3K / 128K", "66.7%");
  assert.equal(await page.getByTestId("context-percent").innerText(), "2.6%");
  await statusBar().locator("summary").press("Enter");
  assert.deepEqual(await statusBar().locator(".context-status-detail span").allTextContents(),
    ["上次请求（Token）", "输入 3,000", "输出 300", "总计 3,300", "缓存输入 2,000", "距阈值 124,700"]);
  await statusBar().locator("summary").press("Enter");
  assert.equal(await runUsage().count(), 1);
  const usageSummary = runUsage().locator("summary");
  assert.equal(await runUsage().getAttribute("open"), null);
  assert.equal(await runUsage().locator("dl").count(), 0);
  assert.match(await usageSummary.getAttribute("aria-label") ?? "", /输入 6,000 Token，输出 600 Token，3 次请求/);
  await usageSummary.press("Enter");
  await runUsage().locator("dl").waitFor({ state: "visible" });
  assert.deepEqual((await runUsage().locator("dd").allTextContents()).slice(0, 6), ["6,000", "600", "6,600", "60", "3,000", "50%"]);
  assert.equal(await runUsage().getByText("—", { exact: true }).count(), 0);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-usage.png") });
  await usageSummary.click();
  assert.deepEqual(await contentOrder(), expectedOrder);
  assert.ok(await timePrefix().locator("pre").isVisible());
  assert.ok(!await page.locator(".message.assistant .tool-section").first().evaluate(details => (details as HTMLDetailsElement).open));
  assert.match(await page.getByTestId("messages").innerText(), /后端时间已读取/);
  assert.match(await page.getByTestId("messages").innerText(), /工具活动/);
  const markdownBody = () => page.locator(".message.assistant .message-body.markdown-body").last();
  const verifyMarkdown = async () => {
    const body = markdownBody();
    assert.equal(await body.locator("h2").innerText(), "计算结果");
    assert.equal(await body.locator("strong").first().innerText(), "重点");
    assert.equal(await body.locator("em").innerText(), "说明");
    assert.equal(await body.locator("del").innerText(), "旧值");
    assert.equal(await body.locator("ol > li > ul > li").innerText(), "计算剩余时间");
    assert.equal(await body.locator("blockquote").innerText(), "以工具返回为准。");
    assert.equal(await body.locator("pre code").textContent(), exampleCode);
    assert.equal(await body.locator(".markdown-code-toolbar span").innerText(), "typescript");
    assert.equal(await body.locator("img,script,iframe,[onerror]").count(), 0);
    assert.equal(await body.getByRole("link", { name: "危险链接" }).count(), 0);
    assert.equal(await body.getByRole("link", { name: "图片：示例图片" }).getAttribute("href"), "https://example.com/picture.png");
    assert.equal(await body.getByRole("link", { name: "实体参数" }).getAttribute("href"), "https://example.com/?a=1&b=2");
    assert.equal(await body.getByRole("link", { name: "实体参数" }).getAttribute("title"), "A & B");
    assert.equal(await body.locator('a[href^="https://example.com/literal"]').getAttribute("href"), "https://example.com/literal?a=1&amp;b=2");
    assert.equal(await body.getByRole("link", { name: "实体协议" }).getAttribute("href"), "https://example.com/entity");
    assert.equal(await body.getByRole("link", { name: "实体危险" }).count(), 0);
    assert.equal(await body.getByRole("link", { name: "图片：A & B" }).getAttribute("href"), "https://example.com/image.png?a=1&b=2");
    assert.equal(await body.getByRole("link", { name: "图片：徽章" }).getAttribute("href"), "https://example.com/project");
    assert.equal(await body.locator('a[href="https://example.com/badge.png"]').count(), 0);
    assert.ok(await body.locator("a").evaluateAll(links => links.every(link => !!link.textContent?.trim())));
    assert.match(await body.innerText(), /<script>window.markdownExecuted=true<\/script>/);
    assert.equal(await page.evaluate(() => (window as unknown as Record<string, unknown>).markdownExecuted), undefined);
    assert.ok(await body.locator(".markdown-table").evaluate(table => table.scrollWidth > table.clientWidth));
    assert.ok(await body.locator("pre").evaluate(pre => pre.scrollWidth > pre.clientWidth));
    assert.ok(await page.getByTestId("messages").evaluate(messages => messages.scrollWidth <= messages.clientWidth));
  };
  await verifyMarkdown();
  assert.equal(await page.locator(".reasoning strong").first().innerText(), "查询后端时间");
  assert.equal(await page.locator(".message.user .markdown-body").count(), 0);
  // Exercise real clipboard IPC without reading or modifying the user's OS clipboard.
  await application.evaluate(({ clipboard }) => {
    const state = { text: "", fail: true };
    Object.assign(globalThis, { markdownClipboard: state });
    clipboard.writeText = async text => {
      if (state.fail) throw new Error("Clipboard unavailable");
      state.text = text;
    };
  });
  await markdownBody().getByRole("button", { name: "复制代码" }).click();
  await markdownBody().getByRole("button", { name: "复制失败，点击重试" }).waitFor();
  await application.evaluate(() => { (globalThis as unknown as { markdownClipboard: { fail: boolean } }).markdownClipboard.fail = false; });
  await markdownBody().getByRole("button", { name: "复制失败，点击重试" }).click();
  await markdownBody().getByRole("button", { name: "已复制", exact: true }).waitFor();
  assert.equal(await application.evaluate(() => (globalThis as unknown as { markdownClipboard: { text: string } }).markdownClipboard.text), exampleCode);
  // Replace the OS browser action, while keeping the real renderer/preload/main validation.
  await application.evaluate(({ shell }) => { shell.openExternal = async () => { throw new Error("Browser unavailable"); }; });
  await markdownBody().getByRole("link", { name: "网页链接" }).click();
  await markdownBody().getByRole("status").filter({ hasText: "无法打开链接，请稍后重试。" }).waitFor();
  await application.evaluate(({ shell }) => {
    Object.assign(globalThis, { markdownOpenedUrls: [] as string[] });
    shell.openExternal = async url => {
      (globalThis as unknown as { markdownOpenedUrls: string[] }).markdownOpenedUrls.push(url);
    };
  });
  await markdownBody().getByRole("link", { name: "网页链接" }).click();
  await markdownBody().getByRole("status").waitFor({ state: "hidden" });
  await markdownBody().getByRole("link", { name: "图片：徽章" }).click();
  await markdownBody().getByRole("link", { name: "实体参数" }).click();
  assert.deepEqual(await application.evaluate(() => (globalThis as unknown as { markdownOpenedUrls: string[] }).markdownOpenedUrls), ["https://example.com/a?x=1&y=2", "https://example.com/project", "https://example.com/?a=1&b=2"]);
  assert.equal(await page.evaluate(async () => (await window.alice.openExternal("file:///etc/passwd")).ok), false);
  assert.ok(page.url().startsWith("file:"));
  assert.equal(remoteRequests, 0);
  // Settings are separate from first-run setup; navigating and dismissing drafts
  // must preserve the current conversation and the saved backend connection.
  await page.getByTestId("open-settings").click();
  const settingsDialog = page.getByTestId("settings-dialog");
  await settingsDialog.waitFor({ state: "visible" });
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  assert.equal(await page.getByTestId("settings-current-url").innerText(), env.ALICE_E2E_URL);
  assert.equal(await page.locator("#settings-connection-status").innerText(), "已连接");
  assert.equal(await page.getByTestId("access-token").getAttribute("placeholder"), "留空使用已保存的令牌");
  const settingsNav = page.getByRole("navigation", { name: "设置分类" });
  await settingsNav.getByRole("button", { name: "压缩", exact: true }).click();
  await page.getByTestId("compression-threshold").fill("3");
  await checkUsage("3.3K / 128K", "66.7%");
  await page.getByTestId("save-compression-settings").click();
  await page.getByTestId("compression-feedback").filter({ hasText: "已保存" }).waitFor();
  await page.getByTestId("close-settings").click();
  await checkUsage("3.3K / 3K", "66.7%");
  assert.equal(await page.getByTestId("context-percent").innerText(), "110%");
  assert.ok(await statusBar().evaluate(bar => bar.classList.contains("at-limit")));
  assert.deepEqual(await statusBar().locator(".context-meter i").evaluateAll(parts =>
    parts.map(part => getComputedStyle(part).getPropertyValue("--fill"))), Array(4).fill("100%"));
  await statusBar().locator("summary").click();
  await statusBar().getByText("超出阈值 300").waitFor();
  await page.locator(".composer-area").screenshot({ path: resolve("tmp/screenshots/alice-context-status.png") });
  await statusBar().locator("summary").click();
  await page.getByTestId("open-settings").click();
  assert.deepEqual(await settingsNav.getByRole("button").allTextContents(), ["后端连接", "模型服务", "上下文目录", "压缩", "开发者选项"]);
  assert.equal(await settingsNav.getByText("待开放").count(), 0);
  await settingsNav.getByRole("button", { name: "模型服务", exact: true }).click();
  assert.ok(await settingsDialog.getByRole("heading", { name: "模型服务", exact: true }).isVisible());
  assert.ok(!await page.getByTestId("backend-url").isVisible());
  assert.deepEqual(systemPrompts, ["", "", ""]);
  const firstRun = service.conversation(service.listConversations()[0]!.id).runs[0]!;
  const prefixedUser = `【系统注入】\n${JSON.stringify({ timestamp: new Date(firstRun.createdAt).toISOString() })}\n\n【输入内容】\n读取后端当前时间，计算今天还剩多久`;
  assert.deepEqual(userPrompts, [[prefixedUser], [prefixedUser], [prefixedUser]]);
  await settingsNav.getByRole("button", { name: "上下文目录", exact: true }).click();
  const catalog = page.getByTestId("context-catalog");
  const rules = catalog.getByRole("tabpanel", { name: "规则" });
  const ruleTab = catalog.getByRole("tab", { name: "规则", exact: true });
  const toolTab = catalog.getByRole("tab", { name: "工具", exact: true });
  const editBasePrompt = rules.getByRole("button", { name: "编辑基础系统提示", exact: true });
  await editBasePrompt.waitFor();
  assert.equal(await ruleTab.getAttribute("aria-selected"), "true");
  assert.deepEqual(await rules.getByRole("heading", { level: 3 }).allTextContents(), contextGroups.slice(0, 3));
  assert.ok(await rules.getByRole("button", { name: "编辑消息时间", exact: true }).isVisible());
  assert.equal(await rules.getByRole("button", { name: "编辑查询时间", exact: true }).count(), 0);
  assert.equal(await catalog.locator(".context-sort-value:visible").count(), 0);
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620));
  await page.waitForFunction(() => innerWidth === 840);
  assert.ok(await rules.locator(".context-catalog-item").last().evaluate(row =>
    row.getBoundingClientRect().bottom <= row.closest(".settings-content")!.getBoundingClientRect().bottom));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-context-rules.png") });
  await toolTab.click();
  const toolsPane = catalog.getByRole("tabpanel", { name: "工具" });
  assert.ok(await toolsPane.getByRole("button", { name: "编辑查询时间", exact: true }).isVisible());
  assert.equal(await catalog.getByRole("button", { name: "编辑消息时间", exact: true }).count(), 0);
  assert.ok(await toolsPane.getByRole("button", { name: "调整查询时间的顺序" }).isDisabled());
  await page.screenshot({ path: resolve("tmp/screenshots/alice-context-tools.png") });
  await toolTab.press("ArrowLeft");
  assert.equal(await ruleTab.getAttribute("aria-selected"), "true");
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820));
  await page.waitForFunction(() => innerWidth === 1180);

  const addPrompt = rules.getByRole("button", { name: "新增系统提示词", exact: true });
  const newPrompt = page.getByRole("dialog", { name: "新增系统提示词", exact: true });
  const deletePrompt = page.getByRole("dialog", { name: "删除系统提示词", exact: true });
  await addPrompt.click();
  await newPrompt.getByLabel("显示名称").fill("临时草稿");
  await newPrompt.getByRole("button", { name: "保存" }).click();
  await newPrompt.getByRole("alert").filter({ hasText: "提示词正文" }).waitFor();
  await newPrompt.getByLabel("提示词正文").fill("待删除");
  await newPrompt.getByRole("button", { name: "保存" }).click();
  const removeDraft = rules.getByRole("button", { name: "删除临时草稿" });
  await removeDraft.click();
  await deletePrompt.getByRole("button", { name: "取消" }).click();
  await removeDraft.click();
  await deletePrompt.getByRole("button", { name: "确认删除" }).click();
  await removeDraft.waitFor({ state: "hidden" });
  assert.equal(context.catalog().some(item => item.displayName === "临时草稿"), false);

  const styleText = "先给结论。\n\n<保持原文>";
  await addPrompt.click();
  await newPrompt.getByLabel("显示名称").fill("回复风格");
  await newPrompt.getByLabel("提示词正文").fill(styleText);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-system-prompt.png") });
  await newPrompt.getByRole("button", { name: "保存" }).click();
  const dragStyle = rules.getByRole("button", { name: "调整回复风格的顺序", exact: true });
  await dragStyle.waitFor();
  const styleId = context.catalog().find(item => item.displayName === "回复风格")?.id;
  assert.ok(styleId);
  const promptRows = rules.getByRole("region", { name: "系统提示词", exact: true }).locator(".context-catalog-item");
  const historyRow = rules.getByRole("region", { name: "会话历史", exact: true }).locator(".context-catalog-item");
  const directoryFeedback = page.locator("#context-catalog-feedback");
  assert.ok(await dragStyle.evaluate(handle => handle.previousElementSibling?.textContent === "删除" && (handle as HTMLButtonElement).draggable));
  const beforeMove = context.catalog();
  await catalog.evaluate(root => {
    root.addEventListener("dragover", () => {
      const values = [...root.querySelectorAll("#context-rules-panel .context-sort-value")];
      root.dataset.visibleRanksDuringDrag = String(values.filter(value => getComputedStyle(value).visibility === "visible").length);
    }, { once: true });
  });
  const dropBefore = { targetPosition: { x: 12, y: 6 } };
  await dragStyle.dragTo(historyRow, dropBefore);
  assert.equal(await catalog.getAttribute("data-visible-ranks-during-drag"), "5");
  assert.equal(await catalog.locator(".context-sort-value:visible").count(), 0);
  assert.deepEqual(context.catalog(), beforeMove);
  await dragStyle.press("Space");
  assert.equal(await catalog.locator(".context-sort-value:visible").count(), 5);
  await dragStyle.press("ArrowUp");
  await page.screenshot({ path: resolve("tmp/screenshots/alice-context-order.png") });
  await dragStyle.press("Escape");
  assert.ok(await settingsDialog.isVisible());
  assert.equal(await catalog.locator(".context-sort-value:visible").count(), 0);
  assert.deepEqual(context.catalog(), beforeMove);

  t.mock.method(storage.contextCatalog, "update", () => { throw new Error("simulated sort save failure"); }, { times: 1 });
  await dragStyle.dragTo(promptRows.first(), dropBefore);
  await directoryFeedback.filter({ hasText: "后端暂时无法完成请求" }).waitFor();
  assert.deepEqual(await promptRows.locator("strong").allTextContents(), ["基础系统提示", "回复风格"]);
  assert.deepEqual(context.catalog(), beforeMove);
  await dragStyle.dragTo(promptRows.first(), dropBefore);
  await directoryFeedback.filter({ hasText: "已保存顺序" }).waitFor();
  assert.deepEqual(await promptRows.locator("strong").allTextContents(), ["回复风格", "基础系统提示"]);
  assert.deepEqual(context.catalog().filter(item => item.kind === "system-prompt").map(item => [item.id, item.sortOrder]),
    [[styleId, 1], ["rule.system-prompt", 2]]);

  const historyRule = context.catalog().find(item => item.id === "rule.history");
  await rules.getByRole("button", { name: "编辑会话历史", exact: true }).click();
  const draftName = catalog.getByRole("textbox", { name: "显示名称" });
  await draftName.fill("已完成对话历史");
  t.mock.method(storage.contextCatalog, "update", () => { throw new Error("simulated rename save failure"); }, { times: 1 });
  await catalog.getByRole("button", { name: "保存", exact: true }).click();
  await directoryFeedback.filter({ hasText: "后端暂时无法完成请求" }).waitFor();
  assert.equal(await draftName.inputValue(), "已完成对话历史");
  await catalog.getByRole("button", { name: "保存", exact: true }).click();
  await catalog.getByRole("button", { name: "编辑已完成对话历史", exact: true }).waitFor();
  assert.deepEqual(context.catalog().find(item => item.id === "rule.history"), { ...historyRule, displayName: "已完成对话历史" });
  await editBasePrompt.click();
  const editPrompt = page.getByRole("dialog", { name: "编辑系统提示词", exact: true });
  const editedText = "用中文回答。\n保留单位。";
  await editPrompt.getByLabel("显示名称").fill("助手基础提示");
  assert.equal(await editPrompt.getByLabel("提示词正文").inputValue(), "你是用户的私人助理。请用中文简洁回答。");
  await editPrompt.getByLabel("提示词正文").fill(editedText);
  t.mock.method(storage.contextCatalog, "update", () => { throw new Error("simulated prompt save failure"); }, { times: 1 });
  await editPrompt.getByRole("button", { name: "保存" }).click();
  await editPrompt.getByRole("alert").filter({ hasText: "后端暂时无法完成请求" }).waitFor();
  assert.equal(await editPrompt.getByLabel("提示词正文").inputValue(), editedText);
  await editPrompt.getByRole("button", { name: "保存" }).click();
  await catalog.getByRole("button", { name: "编辑助手基础提示" }).waitFor();
  const basePrompt = context.catalog().find(item => item.id === "rule.system-prompt");
  assert.equal(basePrompt?.displayName, "助手基础提示");
  assert.equal(basePrompt.sortOrder, 2);
  await settingsNav.getByRole("button", { name: "后端连接", exact: true }).click();
  await mkdir(resolve("tmp/screenshots"), { recursive: true });
  await page.screenshot({ path: resolve("tmp/screenshots/alice-settings.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620); });
  assert.ok(await settingsDialog.evaluate(dialog => {
    const bounds = dialog.getBoundingClientRect();
    return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }));
  assert.ok(await settingsDialog.locator(".settings-content").evaluate(panel => panel.scrollHeight <= panel.clientHeight));
  assert.ok(await page.getByTestId("connect").evaluate(button => {
    const bounds = button.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= innerHeight;
  }));
  await page.screenshot({ path: resolve("tmp/screenshots/alice-settings-compact.png") });
  await application.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820); });
  await page.getByTestId("backend-url").fill("http://localhost:4999");
  assert.equal(await page.getByTestId("access-token").getAttribute("placeholder"), "");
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
  const pin = () => page.getByTestId("persistent-chat");
  await pin().click();
  await page.getByRole("heading", { name: "常驻对话", exact: true }).waitFor();
  await checkUsage("0K / 3K", "—");
  assert.equal(await pin().getAttribute("aria-current"), "true");
  assert.equal(await page.getByTestId("conversation-list").getByText("常驻对话", { exact: true }).count(), 0);
  assert.equal(await page.getByTestId("messages").locator(".message.user").count(), 0);
  await sidebarButton("组装规则").click();
  await contextOption("回复风格").waitFor();
  assert.ok(!await contextOption("回复风格").isChecked());
  await contextOption("回复风格").check();
  await rulePreview("回复风格").click();
  const stylePreview = page.getByRole("dialog", { name: "回复风格预览", exact: true });
  assert.equal(await stylePreview.locator("pre").textContent(), styleText);
  await stylePreview.getByRole("button", { name: "关闭" }).click();
  await saveContext();
  await sidebarButton("收起侧栏").click();
  await page.getByTestId("message-input").fill("在常驻对话中读取时间");
  await page.getByTestId("send").click();
  await runUsage().waitFor();
  assert.equal(await page.locator(".message.assistant > :is(.run-progress, .run-notice)").count(), 0);
  const persistentRun = persistentChat.detail().entries[0]!.run;
  await checkUsage("3.3K / 3K", "66.7%");
  assert.deepEqual(await runUsage().locator(".usage-inline span").allTextContents(), ["↑ ≥ 5,000", "↓ ≥ 500"]);
  await runUsage().locator("summary").click();
  assert.equal(await runUsage().locator("dd").nth(5).innerText(), "—");
  assert.match(await runUsage().locator("p").innerText(), /部分请求未上报/);
  const conversationRun = service.conversation(service.listConversations()[0]!.id).runs[0]!;
  assert.equal(await page.locator(".message.user .message-prefix").count(), 0);
  await assertMessageTime(page, "user", persistentRun.createdAt);
  await assertMessageTime(page, "assistant", persistentRun.messageCreatedAt);
  assert.equal(persistentRun.policy?.id, persistentChatPolicy.id);
  assert.equal(persistentRun.id, "1");
  assert.equal(conversationRun.id, persistentRun.id);
  assert.deepEqual(await contentOrder(), expectedOrder);
  assert.equal(systemPrompts.length, 6);
  for (const prompt of systemPrompts.slice(3)) assert.equal(prompt, `${styleText}\n\n${editedText}`);
  await page.getByTestId("conversation-item").first().click();
  await page.getByTestId("messages").getByText("读取后端当前时间，计算今天还剩多久", { exact: true }).waitFor();
  const firstReasoning = page.locator(".message.assistant .reasoning").first();
  await firstReasoning.locator("summary").click();
  assert.ok(await firstReasoning.evaluate(details => (details as HTMLDetailsElement).open));
  const ordinaryArticle = await page.locator(".message.assistant").elementHandle();
  await pin().click();
  await page.getByTestId("messages").getByText("在常驻对话中读取时间", { exact: true }).waitFor();
  assert.ok(!await firstReasoning.evaluate(details => (details as HTMLDetailsElement).open));
  assert.ok(!await ordinaryArticle.evaluate(article => article.isConnected));
  await sidebarButton("组装规则").click();
  assert.equal(await rulesUsage().inputValue(), "persistent-chat");
  await rulesUsage().selectOption("session-chat");
  await contextOption("助手基础提示").waitFor();
  assert.ok(!await contextOption("助手基础提示").isChecked());
  assert.equal(await messageTime().inputValue(), "1");
  await messageTime().selectOption("3");
  await saveContext();
  assert.equal(context.profile("session-chat").items["rule.message-time"], 3);
  assert.equal(context.profile("persistent-chat").items["rule.message-time"], 0);
  assert.ok(await page.getByRole("heading", { name: "常驻对话", exact: true }).isVisible());

  await sidebarButton("定时任务").click();
  await sidebarButton("组装规则").click();
  assert.equal(await rulesUsage().inputValue(), "session-chat");
  await sidebarButton("收起侧栏").click();
  await sidebarButton("展开侧栏").click();
  assert.equal(await rulesUsage().inputValue(), "persistent-chat");
  await contextOption("助手基础提示").waitFor();
  assert.deepEqual(await systemPromptOrder(), [styleId, "rule.system-prompt"]);
  assert.ok(await contextOption("助手基础提示").isChecked());
  assert.ok(await contextOption("已完成对话历史").isChecked());
  assert.ok(await inputSource().isChecked());
  assert.equal(await messageTime().inputValue(), "0");
  await contextOption("查询时间").uncheck();
  await inputSource().uncheck();
  await messageTime().selectOption({ label: "间隔超过 30 分钟时永久注入" });
  await saveContext();
  assert.equal(context.profile("persistent-chat").items["tool.backend-time"], false);
  assert.equal(context.profile("persistent-chat").items["rule.input-source"], false);
  assert.equal(context.profile("persistent-chat").items["rule.message-time"], 4);
  await page.getByTestId("conversation-item").first().click();
  await page.getByTestId("conversation-item").first().and(page.locator(".selected")).waitFor();
  assert.equal(await rulesUsage().inputValue(), "session-chat");
  await contextOption("助手基础提示").waitFor();
  assert.ok(!await contextOption("助手基础提示").isChecked());
  assert.ok(!await contextOption("已完成对话历史").isChecked());
  assert.ok(await contextOption("查询时间").isChecked());
  assert.ok(await inputSource().isChecked());
  assert.equal(await messageTime().inputValue(), "3");
  await contextOption("已完成对话历史").check();
  await contextDrawer().getByRole("button", { name: "预览已完成对话历史", exact: true }).click();
  const historyDialog = page.getByRole("dialog", { name: "已完成对话历史预览", exact: true });
  const historySection = historyDialog.getByRole("region", { name: "已完成对话历史", exact: true });
  await historySection.getByText(/"role": "tool"/).waitFor();
  assert.match(await historySection.innerText(), /读取后端当前时间，计算今天还剩多久/);
  await historyDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await contextOption("已完成对话历史").uncheck();
  assert.equal(await page.getByTestId("messages").getByText(/模型策略/).count(), 0);
  assert.equal(await page.locator(".message.assistant > .run-notice, .message.assistant > .run-details").count(), 0);
  await sidebarButton("请求记录").click();
  const normalRequestGroup = requestPane.locator(".request-group > summary").filter({ hasText: "读取后端当前时间，计算今天还剩多久" });
  await normalRequestGroup.click();
  assert.match(await normalRequestGroup.innerText(), /3 次请求/);
  assert.equal(await requestPane.locator("pre").count(), 0);
  const secondRound = requestPane.getByRole("button", { name: /^第 2 轮/ });
  const refreshRequests = requestPane.getByRole("button", { name: "刷新", exact: true });
  await refreshRequests.click();
  await refreshRequests.and(requestPane.locator("button:enabled")).waitFor();
  assert.ok(await secondRound.isVisible());
  assert.deepEqual(await secondRound.locator(".usage-inline span").allTextContents(), ["↑ 2,000", "↓ 200"]);
  await page.screenshot({ path: resolve("tmp/screenshots/alice-request-usage-list.png") });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(840, 620));
  await page.waitForFunction(() => innerWidth === 840);
  await secondRound.click();
  const storedRound = service.requestRecords(conversationRun.conversationId).find(group => group.runId === conversationRun.id)?.requests.find(request => request.turn === 2);
  assert.ok(storedRound);
  await verifyRequestViewer(page, service.requestRecord(conversationRun.conversationId, storedRound.id), () =>
    application.evaluate(() => (globalThis as unknown as { markdownClipboard: { text: string } }).markdownClipboard.text));
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1180, 820));
  await page.waitForFunction(() => innerWidth === 1180);
  await pin().click();
  await requestPane.locator(".request-group > summary").filter({ hasText: "在常驻对话中读取时间" }).waitFor();
  assert.equal(await normalRequestGroup.count(), 0);
  await page.getByTestId("conversation-item").first().click();
  await normalRequestGroup.waitFor();
  assert.equal(await requestPane.getByText("在常驻对话中读取时间", { exact: true }).count(), 0);
  // Restart the whole client: connection restores, business data comes from the backend.
  await page.evaluate(() => localStorage.setItem("temporary-probe", "not-persistent"));
  await application.close();
  application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env, timeout: 30_000 });
  page = await application.firstWindow();
  await page.getByTestId("workspace").waitFor({ state: "visible" });
  assert.ok(!await page.getByTestId("connection-dialog").isVisible());
  assert.equal(await page.evaluate(() => localStorage.getItem("temporary-probe")), null);
  await checkUsage("3.3K / 3K", "66.7%");
  await page.getByTestId("messages").getByText("后端时间已读取，今天剩余时间已计算。", { exact: true }).waitFor();
  assert.equal(await page.getByText("在常驻对话中读取时间", { exact: true }).count(), 0);
  await assertMessageTime(page, "user", conversationRun.createdAt);
  await assertMessageTime(page, "assistant", conversationRun.messageCreatedAt);
  assert.deepEqual(await runUsage().locator(".usage-inline span").allTextContents(), ["↑ 6,000", "↓ 600"]);
  await timeSummary().click();
  assert.deepEqual(JSON.parse(await timePrefix().locator("pre").innerText()), originalTimestamp);
  await pin().click();
  await page.getByTestId("messages").getByText("在常驻对话中读取时间", { exact: true }).waitFor();
  await page.getByTestId("conversation-item").first().click();
  await page.getByTestId("messages").getByText("读取后端当前时间，计算今天还剩多久", { exact: true }).waitFor();
  assert.deepEqual(await contentOrder(), expectedOrder);
  await verifyMarkdown();
  await page.getByTestId("message-input").fill("请慢慢回答");
  await page.getByTestId("send").click();
  await page.getByTestId("cancel").waitFor({ state: "visible" });
  await slowStarted.promise;
  await checkUsage("3.3K / 3K", "66.7%");
  assert.deepEqual(userPrompts.at(-1)?.map(message => message.split("\n\n【输入内容】\n").at(-1)), ["请慢慢回答"]);
  await page.locator(".message.assistant > .run-progress").filter({ hasText: "思考中" }).waitFor();
  assert.equal(await page.locator(".message.assistant").last().locator(".message-body").count(), 0);
  await page.getByTestId("cancel").click();
  await page.locator(".message.assistant").last().locator(":scope > .run-notice").filter({ hasText: "已停止" }).waitFor();
  await checkUsage("3.3K / 3K", "66.7%");
  assert.match(await runUsage().last().locator("summary").innerText(), /用量未记录/);
  assert.deepEqual(await contentOrder(), ["text"]);
  assert.match(await page.locator(".message.assistant").last().locator(":scope > .run-notice").innerText(), /已停止/);
  assert.match(await page.locator(".message.assistant").last().innerText(), /以下内容未完成/);
  assert.match(await page.locator(".message.assistant").last().innerText(), /正在回答…/);
  assert.match(await page.locator(".message.assistant").last().locator("pre code").innerText(), /正在回答…/);
  assert.ok(await page.locator(".message.assistant").last().getByRole("button", { name: "复制代码" }).isVisible());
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

test("Electron discovers scheduled chats and updates open rule cards without reopening a view", { timeout: 45_000 }, async t => {
  const slowInput = "定时发送的长任务";
  const fastInput = "定时发送的短任务\n" + "资料".repeat(24_000);
  const newSessionInput = "定时新建会话";
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol,
    listModels: async () => [{ id: "test-model", name: "测试模型" }],
    complete: async () => { throw new Error("Expected streaming"); },
    async *stream(request, options) {
      const input = request.messages.at(-1);
      if (input?.role === "user" && typeof input.content === "string" && input.content.includes("定时发送的短任务")) {
        assert.ok(input.content.endsWith(fastInput));
      }
      if (input?.role === "user" && typeof input.content === "string" && input.content.endsWith(slowInput)) {
        const signal = options?.signal;
        assert.ok(signal);
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      yield { type: "done", result: { providerId: config.id, model: request.model, finishReason: "stop",
        message: { role: "assistant", content: [{ type: "text", text: "定时任务回复" }] } } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  const { policy } = await configureChat(models);
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const storage = openSqliteStorage(":memory:");
  const context = await mockContext(storage.contextCatalog);
  await context.saveProfile("scheduled-task", { items: { "rule.message-time": 1 } });
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
  const conversation = service.createConversation();
  let now = Date.UTC(2031, 11, 4);
  const scheduledTasks = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(service, persistentChat), now: () => now });
  const at = (offset: number) => ({ kind: "once", at: now + offset, timezone: "Asia/Shanghai" } as const);
  scheduledTasks.savePlan({ name: "定时长回复", schedule: at(1_000),
    action: { kind: "llm", text: slowInput, target: { kind: "persistent-chat" } } });
  scheduledTasks.savePlan({ name: "定时短回复", schedule: at(2_000),
    action: { kind: "llm", text: fastInput, target: { kind: "existing-session", sessionId: conversation.id } } });
  scheduledTasks.savePlan({ name: "定时新会话规则", schedule: at(2_000),
    action: { kind: "llm", text: newSessionInput, target: { kind: "new-session" } } });
  scheduledTasks.start();
  const token = randomUUID() + randomUUID();
  const directory = resolve("tmp/e2e", randomUUID());
  const compressionSettings = new FileCompressionSettingsStore(resolve(directory, "compression-settings.json"));
  const server = createBackendServer({ token, service, persistentChat, models, context, scheduledTasks, compressionSettings });
  await mkdir(directory, { recursive: true });
  let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
  t.after(async () => {
    try { await application?.close(); }
    finally {
      await Promise.all([scheduledTasks.stop(), service.stop(), persistentChat.stop()]);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  env.ALICE_E2E_URL = `http://127.0.0.1:${address.port}`;
  env.ALICE_DESKTOP_DATA_DIR = directory;
  delete env.ELECTRON_RUN_AS_NODE;
  application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env });
  const page = await application.firstWindow();
  await page.getByTestId("access-token").fill(token);
  await page.getByTestId("connect").click();
  await page.getByTestId("workspace").waitFor();
  const pin = page.getByTestId("persistent-chat");
  await pin.click();
  await page.locator('#persistent-chat[aria-current="true"]').waitFor();
  const messages = page.getByTestId("messages");
  const schedulePane = page.getByRole("region", { name: "定时任务", exact: true });
  assert.equal(await schedulePane.isVisible(), false);
  const ordinaryChat = page.getByTestId("conversation-item");
  const conversationButton = (id: string) => ordinaryChat.and(page.locator(`[data-conversation-id="${id}"]`));
  const originalConversation = conversationButton(conversation.id);
  await originalConversation.focus();
  const newConversation = service.createConversation();
  assert.equal(await conversationButton(newConversation.id).count(), 0);

  now += 1_000;
  await messages.getByText(slowInput, { exact: true }).waitFor({ timeout: 12_000 });
  await messages.getByText("定时任务 · 定时长回复", { exact: true }).waitFor();
  await assertMessageTime(page, "user", persistentChat.detail().entries[0]!.run.createdAt);
  await conversationButton(newConversation.id).waitFor();
  assert.ok(await originalConversation.evaluate(button => document.activeElement === button));
  const scheduledPrefix = messages.locator(".message.user .message-prefix");
  await scheduledPrefix.locator("summary").filter({ hasText: "前置 · 输入来源、消息时间" }).click();
  assert.deepEqual(await scheduledPrefix.locator("dt span").allTextContents(), ["输入来源", "消息时间"]);
  assert.deepEqual(await scheduledPrefix.locator("dt small").allTextContents(), ["永久", "临时"]);
  assert.deepEqual(JSON.parse(await scheduledPrefix.locator("pre").first().innerText()), {
    scheduledTask: { planName: "定时长回复", scheduledAt: new Date(now).toISOString(), retry: false },
  });
  await page.getByTestId("cancel").click();
  await page.locator(".message.assistant").last().locator(":scope > .run-notice").filter({ hasText: "已停止" }).waitFor();
  assert.equal(persistentChat.detail().entries.at(-1)?.run.status, "cancelled");

  await originalConversation.click();
  await originalConversation.and(page.locator(".selected")).waitFor();
  await page.getByRole("button", { name: "定时任务", exact: true }).click();
  await schedulePane.getByRole("tab", { name: "定时规则" }).click();
  const plans = schedulePane.getByRole("tabpanel", { name: "定时规则" });
  const card = plans.locator("article").filter({ has: page.getByRole("heading", { name: "定时短回复", exact: true }) });
  await card.getByText("已启用", { exact: true }).waitFor();
  const unchangedEdit = plans.getByRole("button", { name: "编辑 定时长回复" });
  await unchangedEdit.focus();

  now += 1_000;
  await card.getByText("已耗尽", { exact: true }).waitFor({ timeout: 12_000 });
  assert.equal(await card.getByRole("button", { name: "暂停" }).count(), 0);
  assert.ok(await unchangedEdit.evaluate(button => document.activeElement === button));
  const scheduledInput = messages.getByText(/^定时发送的短任务/);
  await scheduledInput.waitFor({ timeout: 12_000 });
  assert.ok(await scheduledInput.textContent() === fastInput);
  await messages.getByText("定时任务回复", { exact: true }).waitFor();
  await ordinaryChat.filter({ hasText: newSessionInput }).waitFor();
});

test("Electron keeps the unknown-tool warning visible and identifies a skipped tool", { timeout: 30_000 }, async t => {
  const directory = resolve("tmp/e2e", randomUUID());
  const conversationId = randomUUID();
  const requestId = randomUUID();
  const now = Date.UTC(2026, 0, 1, 12);
  const args = JSON.stringify({ value: "<img src=x onerror=alert(1)>" });
  const detail: ConversationDetail = {
    conversation: { id: conversationId, title: "工具结果", createdAt: now, updatedAt: now },
    messages: [{ id: "2", runId: "1", role: "assistant", createdAt: now }],
    runs: [{
      id: "1", conversationId, requestId, providerId: "test", model: "test", status: "interrupted", turns: 1,
      createdAt: now, updatedAt: now + 86_400_000, finishedAt: now + 86_400_000,
      usage: { requestCount: 1, inputTokens: 12, outputTokens: 3, totalTokens: 15,
        cachedInputTokens: null, reasoningTokens: null, partial: [] },
      content: [
        { type: "tool", status: "unknown", callId: "time", name: "get_backend_time", arguments: args, registeredAt: now, startedAt: now + 1 },
        { type: "tool", status: "skipped", callId: "follow-up", name: "follow_up", arguments: "{}", registeredAt: now, finishedAt: now + 2 },
      ],
    }],
  };
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    switch (request.url) {
      case `/api/v${API_VERSION}/client-session`:
        response.end(JSON.stringify({ status: "connected", credential: "a".repeat(64), timeoutSeconds: 30 })); break;
      case `/api/v${API_VERSION}/info`:
        response.end(JSON.stringify({ version: API_VERSION, chatPolicy: null, persistentChatPolicy: null, tools: [] })); break;
      case `/api/v${API_VERSION}/compression-settings`:
        response.end(JSON.stringify({ thresholdTokens: 128000 })); break;
      case `/api/v${API_VERSION}/conversations/${conversationId}/request-records/latest-usage`:
        response.end("null"); break;
      case `/api/v${API_VERSION}/conversations`:
        response.end(JSON.stringify([detail.conversation])); break;
      case `/api/v${API_VERSION}/conversations/${conversationId}`:
        response.end(JSON.stringify(detail)); break;
      default: response.end("{}");
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  env.ALICE_E2E_URL = `http://127.0.0.1:${address.port}`;
  env.ALICE_DESKTOP_DATA_DIR = directory;
  delete env.ELECTRON_RUN_AS_NODE;
  const application = await _electron.launch({ args: [resolve("dist/desktop/main.cjs")], env });
  t.after(() => application.close());
  const page = await application.firstWindow();
  await page.getByTestId("access-token").fill("test-token");
  await page.getByTestId("connect").click();
  const warning = page.getByText("请先核对实际结果，再决定下一步。", { exact: true });
  await warning.waitFor({ state: "visible" });
  const card = page.locator(".tool-card.unknown");
  assert.ok(await card.isVisible());
  assert.match(await card.innerText(), /读取后端时间.*结果未知/s);
  assert.equal(await card.locator("pre").textContent(), args);
  assert.equal(await card.locator("img").count(), 0);
  assert.deepEqual(await card.locator("dt").allTextContents(), ["登记时间", "开始时间", "参数"]);
  assert.deepEqual(await card.locator("time").evaluateAll(times => times.map(time => time.getAttribute("datetime"))), [new Date(now).toISOString(), new Date(now + 1).toISOString()]);
  await warning.click();
  assert.ok(await warning.isVisible());
  assert.ok(!await card.isVisible());
  assert.ok(await page.getByText("follow_up · 已取消，未执行", { exact: true }).isVisible());
  const usage = page.locator(".run-usage");
  assert.equal(await usage.locator("summary > span").last().innerText(), "—");
  await usage.locator("summary").click();
  assert.equal(await usage.locator("dd").last().innerText(), "—");
});
