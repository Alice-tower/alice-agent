import { app, BrowserWindow, clipboard, ipcMain, safeStorage, session, shell } from "electron";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { BackendClient, ClientError, validateConnection } from "./backend-client.ts";
import { RunReferenceSchema, type BridgeResult, type ConnectionInput, type ConnectionState, type ConnectResult, type RunReference, type RunUpdate } from "./bridge.ts";
import { ImageIdSchema, MAX_IMAGE_BYTES, CompressionSettingsSchema, DeveloperSettingsSchema, ProviderInputSchema, ProviderTestInputSchema, ModelPolicyInputSchema, ModelUsageSchema, ModelUsageInputSchema, SubmitMessageSchema } from "../api/contracts.ts";
import { SystemPromptInputSchema, ContextCatalogEditSchema, ContextCatalogKindSchema, ContextCatalogOrderSchema, ContextItemIdSchema, ContextPreviewInputSchema, ContextSelectionSchema, ContextUsageSchema, ModelRequestScopeSchema, RunIdSchema } from "../api/contracts.ts";
import { ScheduledTaskAcknowledgeSchema, ScheduledTaskPlanInputSchema, ScheduledTaskPlanQuerySchema, ScheduledTaskPlanStatusInputSchema, ScheduledTaskRetryInputSchema, ScheduledTaskRunQuerySchema } from "../api/scheduled-tasks.ts";
import { ConnectionSettings, type PreparedConnectionSettings } from "./settings.ts";
import { externalUrl } from "./external-url.ts";

let window: BrowserWindow | undefined;
let client: BackendClient | undefined;
let watcher: AbortController | undefined;
interface PendingConnection { next: BackendClient; connection: ConnectionInput; save: boolean; takingOver?: boolean; previousLostMessage?: string }
let pendingConnection: PendingConnection | undefined;
let connectionGeneration = 0;
let quitting = false;
const releases = new Set<Promise<void>>();
function release(next: BackendClient): Promise<void> {
  const work = next.close().finally(() => releases.delete(work));
  releases.add(work);
  return work;
}
async function cancelPending() {
  const pending = pendingConnection;
  pendingConnection = undefined;
  if (pending) await release(pending.next);
}
function disconnect(current: BackendClient, message: string) {
  if (client !== current) return;
  // A different URL can point at our current backend. Its old task watcher may
  // report revocation before the successful takeover response reaches us.
  if (pendingConnection?.takingOver) {
    client = undefined;
    stopWatching();
    void release(current);
    pendingConnection.previousLostMessage = message;
    return;
  }
  connectionGeneration++;
  client = undefined;
  void release(current);
  stopWatching();
  void cancelPending();
  state({ state: "disconnected", message });
}
let defaultUrl = process.env.ALICE_E2E_URL ?? "http://127.0.0.1:4317";
let savedConnection: ConnectionInput | undefined;
let settingsError: string | undefined;
let settings: ConnectionSettings;
const idSchema = z.uuid();
const localEntry = pathToFileURL(join(__dirname, "index.html")).href;
const allowInsecureLan = process.env.ALICE_ALLOW_INSECURE_LAN === "1";
app.setName("Alice");
if (process.env.ALICE_DESKTOP_DATA_DIR) app.setPath("userData", process.env.ALICE_DESKTOP_DATA_DIR);

function requireClient(): BackendClient {
  if (!client) throw new ClientError("请先连接后端。");
  return client;
}
function state(value: ConnectionState) { window?.webContents.send("desktop:connection", value); }
function stopWatching() { watcher?.abort(); watcher = undefined; }

function handle<T>(name: string, action: (...args: unknown[]) => T | Promise<T>) {
  ipcMain.handle(`desktop:${name}`, async (event, ...args: unknown[]): Promise<BridgeResult<T>> => {
    if (!window || event.sender !== window.webContents || event.senderFrame?.url !== localEntry) {
      return { ok: false, error: "不允许来自此窗口的请求。" };
    }
    try { return { ok: true, value: await action(...args) }; }
    catch (error) { return { ok: false, error: error instanceof ClientError ? error.message : "无法完成操作，请检查连接和输入。" }; }
  });
}

async function watch(target: RunReference) {
  stopWatching();
  const active = new AbortController();
  watcher = active;
  const current = requireClient();
  let attempt = 0;
  while (!active.signal.aborted && client === current) {
    try {
      await current.follow(target, active.signal, run => {
        if (active.signal.aborted || client !== current) return;
        state({ state: "connected" });
        const update: RunUpdate = { scope: target.scope, run };
        window?.webContents.send("desktop:run", update);
      });
      return;
    } catch (error) {
      if (active.signal.aborted || client !== current) return;
      if (error instanceof ClientError && error.kind !== "connection") {
        disconnect(current, error.message);
        return;
      }
      state({ state: "reconnecting", message: "网络连接中断，正在恢复任务状态…" });
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); active.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, Math.min(1000 * 2 ** attempt++, 10_000));
        active.signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}

handle("settings", () => ({ baseUrl: defaultUrl, configured: !!savedConnection, ...(settingsError ? { error: settingsError } : {}) }));
async function finishConnect(pending: PendingConnection, replaceOccupancyId?: string): Promise<ConnectResult> {
  let prepared: PreparedConnectionSettings | undefined;
  try {
    const result = await pending.next.connect(replaceOccupancyId);
    if (pendingConnection !== pending) throw new ClientError("连接尝试已取消。");
    if (result.status === "occupied") {
      pending.takingOver = false;
      if (pending.previousLostMessage) throw new ClientError(pending.previousLostMessage);
      return result;
    }
    const info = await pending.next.info();
    if (pendingConnection !== pending) throw new ClientError("连接尝试已取消。");
    if (pending.save) {
      try { prepared = await settings.prepare(pending.connection); }
      catch (error) { throw new ClientError(error instanceof Error ? error.message : "无法保存后端连接。"); }
    }
    if (pendingConnection !== pending || !pending.next.connected) throw new ClientError("连接尝试已结束，请重新连接。");
    try { prepared?.commit(); }
    catch (error) { throw new ClientError(error instanceof Error ? error.message : "无法保存后端连接。"); }
    if (pending.save) { savedConnection = pending.connection; settingsError = undefined; }
    const previous = client;
    stopWatching();
    client = pending.next;
    pendingConnection = undefined;
    connectionGeneration++;
    defaultUrl = pending.connection.baseUrl;
    if (previous) await release(previous);
    if (client !== pending.next) throw new ClientError("连接已结束，请重新连接。");
    state({ state: "connected" });
    return { status: "connected", info };
  } catch (error) {
    if (pendingConnection === pending) pendingConnection = undefined;
    try { await prepared?.discard(); }
    finally { await release(pending.next); }
    if (pending.previousLostMessage && !client) state({ state: "disconnected", message: pending.previousLostMessage });
    throw error;
  }
}
async function connect(connection: ConnectionInput, save: boolean): Promise<ConnectResult> {
  const generation = ++connectionGeneration;
  await cancelPending();
  if (generation !== connectionGeneration) throw new ClientError("连接尝试已取消。");
  // Saving the already connected backend must not compete with our own session.
  if (client?.matches(connection)) return { status: "connected", info: await client.info() };
  const next = new BackendClient(connection, allowInsecureLan, { onDisconnect: message => disconnect(next, message) });
  const pending = { next, connection, save };
  pendingConnection = pending;
  return finishConnect(pending);
}
handle("connect", async (input) => {
  const candidate = z.strictObject({ baseUrl: z.string(), token: z.string() }).parse(input);
  if (!candidate.token && savedConnection && candidate.baseUrl.replace(/\/+$/, "") === savedConnection.baseUrl) candidate.token = savedConnection.token;
  return connect(validateConnection(candidate, allowInsecureLan), true);
});
handle("restore", () => savedConnection ? connect(savedConnection, false) : undefined);
handle("takeover", id => {
  if (!pendingConnection) throw new ClientError("连接尝试已结束，请重新连接。");
  const occupancyId = idSchema.parse(id);
  pendingConnection.takingOver = true;
  return finishConnect(pendingConnection, occupancyId);
});
handle("cancelConnect", async () => { connectionGeneration++; await cancelPending(); });
handle("close", () => { app.quit(); });
handle("copyText", async input => { await clipboard.writeText(z.string().parse(input)); });
handle("openExternal", async input => {
  const url = externalUrl(z.string().max(8192).parse(input));
  if (!url) throw new ClientError("仅支持打开 HTTP 或 HTTPS 网页链接。");
  try { await shell.openExternal(url); }
  catch { throw new ClientError("无法打开链接，请稍后重试。"); }
});
handle("models", input => requireClient().models(idSchema.parse(input)));
handle("info", () => requireClient().info());
handle("developerSettings", () => requireClient().developerSettings());
handle("saveDeveloperSettings", input => requireClient().saveDeveloperSettings(DeveloperSettingsSchema.parse(input)));
handle("compressionSettings", () => requireClient().compressionSettings());
handle("saveCompressionSettings", input => requireClient().saveCompressionSettings(CompressionSettingsSchema.parse(input)));
handle("contextCatalog", () => requireClient().contextCatalog());
handle("createSystemPrompt", input => requireClient().createSystemPrompt(SystemPromptInputSchema.parse(input)));
handle("deleteSystemPrompt", id => requireClient().deleteSystemPrompt(ContextItemIdSchema.parse(id)));
handle("saveContextCatalogItem", (id, input) => requireClient().saveContextCatalogItem(ContextItemIdSchema.parse(id), ContextCatalogEditSchema.parse(input)));
handle("saveContextCatalogOrder", (kind, itemIds) => requireClient().saveContextCatalogOrder(
  ContextCatalogKindSchema.parse(kind), ContextCatalogOrderSchema.parse({ itemIds }).itemIds,
));
handle("contextProfile", usage => requireClient().contextProfile(ContextUsageSchema.parse(usage)));
handle("contextPreview", input => requireClient().contextPreview(ContextPreviewInputSchema.parse(input)));
handle("saveContextProfile", (usage, input) => requireClient().saveContextProfile(ContextUsageSchema.parse(usage), ContextSelectionSchema.parse(input)));
handle("modelSettings", () => requireClient().modelSettings());
handle("savePolicy", (input, id) => requireClient().savePolicy(ModelPolicyInputSchema.parse(input), idSchema.optional().parse(id)));
handle("deletePolicy", id => requireClient().deletePolicy(idSchema.parse(id)));
handle("setUsage", (usage, input) => requireClient().setUsage(ModelUsageSchema.parse(usage), ModelUsageInputSchema.parse(input)));
handle("providers", () => requireClient().providers());
handle("saveProvider", (input, id) => requireClient().saveProvider(ProviderInputSchema.parse(input), idSchema.optional().parse(id)));
handle("deleteProvider", id => requireClient().deleteProvider(idSchema.parse(id)));
handle("testProvider", (input, id) => requireClient().testProvider(ProviderTestInputSchema.parse(input), idSchema.optional().parse(id)));
handle("conversations", () => requireClient().conversations());
handle("createConversation", () => requireClient().createConversation());
handle("conversation", input => requireClient().conversation(idSchema.parse(input)));
handle("latestRequestUsage", scope => requireClient().latestRequestUsage(ModelRequestScopeSchema.parse(scope)));
handle("requestRecords", scope => requireClient().requestRecords(ModelRequestScopeSchema.parse(scope)));
handle("requestRecord", (scope, id) => requireClient().requestRecord(ModelRequestScopeSchema.parse(scope), RunIdSchema.parse(id)));
handle("scheduledTaskSummary", () => requireClient().scheduledTaskSummary());
handle("scheduledTaskUpcoming", () => requireClient().scheduledTaskUpcoming());
handle("scheduledTaskRuns", input => requireClient().scheduledTaskRuns(ScheduledTaskRunQuerySchema.parse(input)));
handle("scheduledTaskRun", id => requireClient().scheduledTaskRun(idSchema.parse(id)));
handle("scheduledTaskPlans", input => requireClient().scheduledTaskPlans(ScheduledTaskPlanQuerySchema.parse(input)));
handle("saveScheduledTaskPlan", (input, id) => requireClient().saveScheduledTaskPlan(ScheduledTaskPlanInputSchema.parse(input), idSchema.optional().parse(id)));
handle("enableScheduledTaskPlan", (id, enabled) => requireClient().enableScheduledTaskPlan(idSchema.parse(id), ScheduledTaskPlanStatusInputSchema.parse({ enabled }).enabled));
handle("acknowledgeScheduledTaskFailures", ids => requireClient().acknowledgeScheduledTaskFailures(ScheduledTaskAcknowledgeSchema.parse({ ids }).ids));
handle("retryScheduledTaskRun", (id, requestId) => requireClient().retryScheduledTaskRun(idSchema.parse(id), ScheduledTaskRetryInputSchema.parse({ requestId }).requestId));
handle("uploadImage", bytes => {
  if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new ClientError("图片为空或超过 20 MiB。");
  }
  return requireClient().uploadImage(bytes);
});
handle("readImage", id => requireClient().readImage(ImageIdSchema.parse(id)));
handle("submit", (id, input) => requireClient().submit(idSchema.parse(id), SubmitMessageSchema.parse(input)));
handle("persistentChat", () => requireClient().persistentChat());
handle("submitPersistentChat", input => requireClient().submitPersistentChat(SubmitMessageSchema.parse(input)));
handle("cancel", input => requireClient().cancel(RunReferenceSchema.parse(input)));
handle("watch", input => {
  const target = RunReferenceSchema.optional().parse(input);
  if (!target) { stopWatching(); return; }
  const current = requireClient();
  void watch(target).catch(() => disconnect(current, "无法获取任务状态，请重新连接。"));
});

async function createWindow() {
  settings = new ConnectionSettings(app.getPath("userData"), {
    encrypt: async value => {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error("Secure storage unavailable");
      return safeStorage.encryptStringAsync(value);
    },
    decrypt: async value => (await safeStorage.decryptStringAsync(value)).result,
  });
  try {
    const saved = await settings.read();
    savedConnection = saved ? validateConnection(saved, allowInsecureLan) : undefined;
    if (savedConnection) defaultUrl = savedConnection.baseUrl;
  } catch (error) { savedConnection = undefined; settingsError = error instanceof Error ? error.message : "无法读取连接设置。"; }
  const uiSession = session.fromPartition("alice-ui", { cache: false });
  window = new BrowserWindow({
    width: 1180, height: 820, minWidth: 840, minHeight: 620,
    title: "Alice", backgroundColor: "#f7f7f4",
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, session: uiSession },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  window.on("closed", () => {
    connectionGeneration++;
    stopWatching(); window = undefined;
    const previous = client; client = undefined;
    if (previous) void release(previous);
    void cancelPending();
  });
  await window.loadFile(join(__dirname, "index.html"));
}

void app.whenReady().then(createWindow);
app.on("activate", () => { if (!window) void createWindow(); });
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", event => {
  if (quitting) return;
  event.preventDefault(); quitting = true;
  connectionGeneration++;
  stopWatching();
  const previous = client; client = undefined;
  if (previous) void release(previous);
  void cancelPending();
  void Promise.allSettled([...releases]).then(() => app.quit());
});
