import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { _electron } from "playwright";
import { API_VERSION } from "../../src/api/contracts.ts";

async function launchRenderer(t: TestContext, mockBridge: string) {
  const temp = resolve("tmp/backend-switch", randomUUID());
  await mkdir(temp, { recursive: true });
  const main = resolve(temp, "main.cjs");
  const preload = resolve(temp, "preload.cjs");
  await writeFile(main, `const {app,BrowserWindow}=require('electron');
    app.setPath('userData',process.env.ALICE_DESKTOP_DATA_DIR);
    app.whenReady().then(()=>new BrowserWindow({webPreferences:{preload:process.env.ALICE_TEST_PRELOAD,contextIsolation:true,sandbox:true,nodeIntegration:false}}).loadFile(process.env.ALICE_TEST_PAGE));
    app.on('window-all-closed',()=>app.quit());`);
  await writeFile(preload, `const {contextBridge,ipcRenderer}=require('electron');\n${mockBridge}`);
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, { ALICE_DESKTOP_DATA_DIR: resolve(temp, "desktop"), ALICE_TEST_PRELOAD: preload, ALICE_TEST_PAGE: resolve("dist/desktop/index.html") });
  const app = await _electron.launch({ args: [main], env });
  t.after(async () => { await app.close(); });
  return { app, page: await app.firstWindow() };
}

test("a delayed request from the previous backend cannot overwrite the current workspace", async t => {
  const { app, page } = await launchRenderer(t, `
    let backend='A',lists=0,holdConnect=false;ipcRenderer.on('test:hold-connect',()=>{holdConnect=true});
    const ok=value=>({ok:true,value});
    const conversation=id=>({id,title:'Backend-'+id,createdAt:0,updatedAt:0});
    const info={version:${API_VERSION},chatPolicy:{id:'00000000-0000-4000-8000-000000000001',name:'Test policy'},persistentChatPolicy:null,tools:[]};
    contextBridge.exposeInMainWorld('alice',{
      settings:async()=>ok({baseUrl:'http://localhost:4001',configured:true}),restore:async()=>ok({status:'connected',info}),
      connect:async()=>{backend='B';if(holdConnect){holdConnect=false;await new Promise(resolve=>ipcRenderer.once('test:release',resolve))}return ok({status:'connected',info})},models:async()=>ok([{id:'model',name:'model'}]),
      conversations:async()=>{const captured=backend;if(++lists===2)await new Promise(resolve=>ipcRenderer.once('test:release',resolve));return ok([conversation(captured)])},
      conversation:async id=>id===backend?ok({conversation:conversation(backend),messages:[],runs:[]}):{ok:false,error:'not found'},
      createConversation:async()=>ok(conversation('new-A')),watch:async()=>ok(),onRun:()=>()=>{},onConnection:handler=>{const listener=(_event,value)=>handler(value);ipcRenderer.on('test:connection',listener);return()=>ipcRenderer.removeListener('test:connection',listener)}
    });`);
  await page.getByTestId("conversation-list").getByText("Backend-A", { exact: true }).waitFor();
  await page.getByTestId("new-conversation").click();
  await page.getByTestId("open-settings").click();
  await page.getByTestId("settings-dialog").waitFor({ state: "visible" });
  assert.equal(await page.getByTestId("settings-current-url").innerText(), "http://localhost:4001");
  await page.getByTestId("backend-url").fill("http://localhost:4002");
  await page.getByTestId("access-token").fill("test-token");
  await page.getByTestId("connect").click();
  await page.getByTestId("conversation-list").getByText("Backend-B", { exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.webContents.send("test:release"); });
  await page.waitForTimeout(100);
  const sidebar = await page.getByTestId("conversation-list").innerText();
  assert.match(sidebar, /Backend-B/);
  assert.doesNotMatch(sidebar, /Backend-A/);
  assert.ok(!await page.getByTestId("error").isVisible());
  // A late connection response after invalidation must not reopen setup above
  // the reconnect/close dialog or restore any cleared business data.
  await page.getByTestId("open-settings").click();
  await page.getByTestId("backend-url").fill("http://localhost:4003");
  await page.getByTestId("access-token").fill("test-token");
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.webContents.send("test:hold-connect"); });
  await page.getByTestId("connect").click(); await page.waitForTimeout(50);
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.webContents.send("test:connection", { state: "disconnected", message: "连接已失效" }); });
  await page.getByTestId("disconnected-dialog").waitFor({ state: "visible" });
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.webContents.send("test:release"); });
  await page.waitForTimeout(100);
  assert.equal(await page.locator("dialog[open]").count(), 1);
  assert.ok(!await page.getByTestId("workspace").isVisible());
  assert.equal(await page.getByTestId("conversation-list").locator("button").count(), 0);
});

test("desktop retries unconfirmed submissions and clears confirmed retry IDs", { timeout: 30_000 }, async t => {
  const { app, page } = await launchRenderer(t, `
    const ok = value => ({ ok: true, value });
    const waitFor = channel => new Promise(resolve => ipcRenderer.once(channel, resolve));
    const policy = { id: '00000000-0000-4000-8000-000000000001', name: 'Test policy' };
    const info = { version: ${API_VERSION}, chatPolicy: policy, persistentChatPolicy: policy, tools: [] };
    const ordinary = { id: '00000000-0000-4000-8000-000000000002', title: '普通会话', createdAt: 0, updatedAt: 0 };
    const snapshot = { id: '1', requestId: 'ordinary', conversationId: ordinary.id, providerId: 'mock', model: 'mock', turns: 0, createdAt: 1, updatedAt: 1, content: [] };
    let ordinaryRun = { ...snapshot, status: 'running' };
    let lists = 0;
    const submitted = [];
    const accepted = new Map();
    contextBridge.exposeInMainWorld('submissionTest', { submitted: () => submitted, listCount: () => lists });
    contextBridge.exposeInMainWorld('alice', {
      settings: async () => ok({ baseUrl: 'http://localhost:4001', configured: true }),
      restore: async () => ok({ status: 'connected', info }),
      conversations: async () => {
        if (++lists === 2) {
          await waitFor('test:release-list');
          return ok([{ ...ordinary, title: '已刷新普通会话' }]);
        }
        return ok([ordinary]);
      },
      conversation: async () => ok({ conversation: ordinary, messages: [], runs: [ordinaryRun] }),
      persistentChat: async () => ok({ entries: [...accepted.values()] }),
      submitPersistentChat: async input => {
        const attempt = submitted.push(input);
        await waitFor('test:release-submit');
        if (attempt === 1) return { ok: false, error: '提交响应丢失' };
        if (!accepted.has(input.requestId)) {
          accepted.set(input.requestId, { text: input.text, run: { ...snapshot,
            id: String(accepted.size + 1), requestId: input.requestId, status: 'completed', finishedAt: 2, updatedAt: 2,
          } });
        }
        return attempt === 3 ? { ok: false, error: '提交响应丢失' } : ok(accepted.get(input.requestId).run);
      },
      onRun: handler => {
        ipcRenderer.on('test:complete-ordinary', () => {
          ordinaryRun = { ...ordinaryRun, status: 'completed', finishedAt: 2, updatedAt: 2 };
          handler({ scope: 'conversation', run: ordinaryRun });
        });
        return () => {};
      },
      watch: async () => ok(), onConnection: () => () => {},
    });`);
  const sendSignal = (channel: string) => app.evaluate(({ BrowserWindow }, channel) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send(channel);
  }, channel);
  const requests = () => page.evaluate(() => (window as unknown as {
    submissionTest: { submitted(): { requestId: string; text: string }[] };
  }).submissionTest.submitted());
  const waitForSubmit = (count: number) => page.waitForFunction(count => (window as unknown as {
    submissionTest: { submitted(): unknown[] };
  }).submissionTest.submitted().length === count, count);
  const sidebar = page.getByTestId("conversation-list");
  const pin = page.getByTestId("persistent-chat");
  const editor = page.getByTestId("message-input");
  const send = page.getByTestId("send");
  const messages = page.getByTestId("messages");
  const lost = page.getByTestId("error").filter({ hasText: "提交响应丢失" });
  await page.getByRole("heading", { name: "普通会话", exact: true }).waitFor();
  await sendSignal("test:complete-ordinary");
  await page.getByTestId("run-status").filter({ hasText: "已完成" }).waitFor();
  await page.waitForFunction(() => (window as unknown as { submissionTest: { listCount(): number } }).submissionTest.listCount() === 2);
  await pin.click();
  await page.getByRole("heading", { name: "常驻对话", exact: true }).waitFor();
  await editor.fill("执行一次");
  await send.click();
  await waitForSubmit(1);
  await sendSignal("test:release-list");
  const refreshedOrdinary = sidebar.getByRole("button", { name: /已刷新普通会话/ });
  await refreshedOrdinary.waitFor();
  assert.ok(await refreshedOrdinary.isDisabled());
  await sendSignal("test:release-submit");
  await lost.waitFor();

  await refreshedOrdinary.click();
  await page.getByRole("heading", { name: "普通会话", exact: true }).waitFor();
  await pin.click();
  await page.getByRole("heading", { name: "常驻对话", exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "执行一次");
  await send.click();
  await editor.fill("等待时写的下一条");
  await waitForSubmit(2);
  await sendSignal("test:release-submit");
  await messages.getByText("执行一次", { exact: true }).waitFor();
  const submitted = await requests();
  assert.deepEqual(submitted, [submitted[0], submitted[0]]);
  assert.equal(await messages.locator(".message.user").count(), 1);
  assert.equal(await editor.inputValue(), "等待时写的下一条");

  // This time the request is saved despite the lost response. History confirms it.
  await send.click();
  await waitForSubmit(3);
  await sendSignal("test:release-submit");
  await lost.waitFor();
  await pin.click();
  const repeated = messages.getByText("等待时写的下一条", { exact: true });
  await repeated.waitFor();
  assert.equal(await editor.inputValue(), "");

  await editor.fill("等待时写的下一条");
  await send.click();
  await waitForSubmit(4);
  const [, , confirmed, newSubmission] = await requests();
  assert.equal(newSubmission?.text, confirmed?.text);
  assert.notEqual(newSubmission?.requestId, confirmed?.requestId);
  await sendSignal("test:release-submit");
  await repeated.nth(1).waitFor();
});

test("desktop tracks an accepted run while its history refresh is pending or failed", { timeout: 30_000 }, async t => {
  const { page } = await launchRenderer(t, `
    const ok = value => ({ ok: true, value });
    const policy = { id: '00000000-0000-4000-8000-000000000001', name: 'Test policy' };
    const info = { version: ${API_VERSION}, chatPolicy: policy, persistentChatPolicy: policy, tools: [] };
    const conversation = { id: '00000000-0000-4000-8000-000000000002', title: '普通会话', createdAt: 0, updatedAt: 0 };
    const { promise: history, resolve: resolveHistory } = Promise.withResolvers();
    const userPrefix = { temporary: [{ ruleId: 'rule.message-time', displayName: '消息时间', position: 0,
      data: { timestamp: new Date(1).toISOString() } }], permanent: [] };
    let run, text, listener, watched, cancelled;
    let historyRequested = false;
    contextBridge.exposeInMainWorld('trackingTest', {
      state: () => ({ watched, historyRequested, cancelled }),
      failHistory: () => { resolveHistory({ ok: false, error: '暂时无法刷新历史' }); },
      finishCancellation: () => {
        run = { ...run, status: 'cancelled', finishedAt: 3, updatedAt: 3 };
        listener({ scope: 'conversation', run });
      },
    });
    contextBridge.exposeInMainWorld('alice', {
      settings: async () => ok({ baseUrl: 'http://localhost:4001', configured: true }),
      restore: async () => ok({ status: 'connected', info }),
      conversations: async () => ok([conversation]),
      conversation: async () => {
        if (!run) return ok({ conversation, messages: [], runs: [] });
        if (run.status === 'running') { historyRequested = true; return history; }
        const messages = [{ id: run.id, runId: run.id, role: 'user', text, createdAt: 1, userPrefix }];
        return ok({ conversation, messages, runs: [run] });
      },
      submit: async (_id, input) => {
        text = input.text;
        run = { id: '1', requestId: input.requestId, conversationId: conversation.id, providerId: 'mock', model: 'mock',
          status: 'running', turns: 0, content: [], createdAt: 1, updatedAt: 1 };
        return ok({ ...run, userPrefix });
      },
      cancel: async target => {
        cancelled = target;
        run = { ...run, status: 'cancelling', updatedAt: 2 };
        return ok(run);
      },
      watch: async target => { watched = target; return ok(); },
      onRun: handler => { listener = handler; return () => {}; },
      onConnection: () => () => {},
    });`);
  type TrackingWindow = { trackingTest: {
    state(): { watched?: { scope: string; id: string }; historyRequested: boolean; cancelled?: { scope: string; id: string } };
    failHistory(): void;
    finishCancellation(): void;
  } };
  const state = () => page.evaluate(() => (window as unknown as TrackingWindow).trackingTest.state());
  const cancel = page.getByTestId("cancel");
  const status = page.getByTestId("run-status");
  const message = page.getByTestId("messages").getByText("已提交的消息", { exact: true });
  await page.getByRole("heading", { name: "普通会话", exact: true }).waitFor();
  await page.getByTestId("message-input").fill("已提交的消息");
  await page.getByTestId("send").click();
  await page.waitForFunction(() => (window as unknown as TrackingWindow).trackingTest.state().historyRequested);
  await message.waitFor();
  const prefix = page.locator(".message.user .message-prefix");
  await prefix.locator("summary").filter({ hasText: "前置 · 消息时间" }).click();
  assert.deepEqual(JSON.parse(await prefix.locator("pre").innerText()), { timestamp: new Date(1).toISOString() });
  assert.deepEqual((await state()).watched, { scope: "conversation", id: "1" });
  assert.ok(await cancel.isEnabled());

  await page.evaluate(() => (window as unknown as TrackingWindow).trackingTest.failHistory());
  await page.getByTestId("error").filter({ hasText: "暂时无法刷新历史" }).waitFor();
  await cancel.click();
  await status.filter({ hasText: "正在停止" }).waitFor();
  assert.deepEqual((await state()).cancelled, { scope: "conversation", id: "1" });
  await page.evaluate(() => (window as unknown as TrackingWindow).trackingTest.finishCancellation());
  await status.filter({ hasText: "已停止" }).waitFor();
  assert.equal(await message.count(), 1);
  assert.ok(await prefix.locator("pre").isVisible());
});
