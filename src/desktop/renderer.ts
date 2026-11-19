import type { DesktopBridge, BridgeResult, ConnectResult } from "./bridge.ts";
import type { DeveloperSettings, Conversation, ConversationDetail, RunSnapshot, ServerInfo } from "../api/contracts.ts";
import { ModelSettings } from "./model-settings.ts";
import { modelParameterSummary } from "./model-parameters.ts";
import { renderMarkdown } from "./markdown.ts";

declare global { interface Window { alice: DesktopBridge } }

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}
const ui = {
  developerForm: element<HTMLFormElement>("developer-form"), developerFeedback: element<HTMLElement>("developer-feedback"),
  timeout: element<HTMLInputElement>("client-session-timeout"), saveDeveloper: element<HTMLButtonElement>("save-developer-settings"),
  occupied: element<HTMLDialogElement>("occupied-dialog"), disconnected: element<HTMLDialogElement>("disconnected-dialog"),
  occupiedError: element<HTMLElement>("occupied-error"), disconnectedMessage: element<HTMLElement>("disconnected-message"),
  takeover: element<HTMLButtonElement>("takeover"), cancelConnect: element<HTMLButtonElement>("cancel-connect"),
  closeSetup: element<HTMLButtonElement>("close-setup"),
  connectionForm: element<HTMLFormElement>("connection-form"),
  dialog: element<HTMLDialogElement>("connection-dialog"),
  settingsDialog: element<HTMLDialogElement>("settings-dialog"),
  settingsNav: element<HTMLElement>("settings-nav"),
  setupConnectionSlot: element<HTMLElement>("setup-connection-slot"), settingsConnectionSlot: element<HTMLElement>("settings-connection-slot"),
  settingsCurrentUrl: element<HTMLElement>("settings-current-url"), settingsConnectionStatus: element<HTMLElement>("settings-connection-status"),
  workspace: element<HTMLElement>("workspace"), setup: element<HTMLElement>("setup-screen"),
  connectionError: element<HTMLElement>("connection-error"),
  openSettings: element<HTMLButtonElement>("open-settings"), closeSettings: element<HTMLButtonElement>("close-settings"),
  url: element<HTMLInputElement>("backend-url"), token: element<HTMLInputElement>("access-token"),
  connect: element<HTMLButtonElement>("connect"),
  connectionStatus: element<HTMLSpanElement>("connection-status"),
  connectionDescription: element<HTMLParagraphElement>("connection-description"),
  newConversation: element<HTMLButtonElement>("new-conversation"), list: element<HTMLElement>("conversation-list"),
  messages: element<HTMLElement>("messages"), title: element<HTMLElement>("conversation-title"),
  form: element<HTMLFormElement>("message-form"), input: element<HTMLTextAreaElement>("message-input"),
  send: element<HTMLButtonElement>("send"), cancel: element<HTMLButtonElement>("cancel"),
  runStatus: element<HTMLElement>("run-status"), error: element<HTMLElement>("error"),
};
let connected = false;
let info: ServerInfo | undefined;
let conversations: Conversation[] = [];
let selected: string | undefined;
let detail: ConversationDetail | undefined;
let currentRun: RunSnapshot | undefined;
let sending = false;
let connecting = false;
let configured = false;
let entered = false;
let savedUrl = "";
let selectionGeneration = 0;
let backendGeneration = 0;
let pendingSubmit: { requestId: string; text: string; conversationId: string } | undefined;
let occupancyId: string | undefined;
let candidateUrl = "";
let developerBusy = false;
let developerSettings: DeveloperSettings | undefined;
const modelSettings = new ModelSettings(window.alice, async () => {
  try {
    info = await unwrap(window.alice.info());
    showError(info.chatPolicy ? undefined : "请先在“设置 → 模型服务 → 功能使用”设置主策略，或单独设置对话策略。");
    updateControls();
  }
  catch (error) { showError(error); throw error; }
}, updateControls);

// Requests can arrive in a different order. Terminal snapshots are final.
function acceptRun(next: RunSnapshot | undefined) {
  if (!next) { currentRun = undefined; return; }
  if (currentRun?.id === next.id) {
    if (currentRun.status !== "running" && next.status === "running") return;
    if (next.updatedAt < currentRun.updatedAt) return;
  }
  currentRun = next;
}

class StaleBackendResponse extends Error {}

async function unwrap<T>(value: Promise<BridgeResult<T>>, generation = backendGeneration): Promise<T> {
  const result = await value;
  if (generation !== backendGeneration) throw new StaleBackendResponse();
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function showError(error?: unknown) {
  if (error instanceof StaleBackendResponse) return;
  ui.error.textContent = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  ui.error.hidden = !ui.error.textContent;
}
function updateControls() {
  const active = currentRun?.status === "running";
  ui.send.disabled = !connected || !info?.chatPolicy || !ui.input.value.trim() || active || sending;
  ui.cancel.hidden = !active;
  ui.cancel.disabled = !connected;
  ui.input.disabled = !connected;
  ui.newConversation.disabled = !connected || sending;
  ui.connect.disabled = connecting || modelSettings.busy || developerBusy || ui.occupied.open;
  ui.takeover.disabled = connecting; ui.cancelConnect.disabled = connecting;
  ui.closeSetup.hidden = entered;
  ui.url.disabled = connecting; ui.token.disabled = connecting;
  ui.closeSettings.disabled = connecting || modelSettings.busy || developerBusy;
  ui.timeout.disabled = developerBusy || !developerSettings;
  ui.saveDeveloper.disabled = developerBusy || !developerSettings;
  ui.connect.textContent = connecting ? "连接中…" : entered ? "保存并连接" : "连接并进入";
  for (const button of ui.settingsNav.querySelectorAll<HTMLButtonElement>("button")) button.disabled = connecting || developerBusy;
  for (const button of ui.list.querySelectorAll<HTMLButtonElement>("button")) button.disabled = sending;
}

function renderConversations() {
  ui.list.replaceChildren();
  if (!conversations.length) {
    const empty = document.createElement("p"); empty.className = "list-empty"; empty.textContent = connected ? "开始第一段对话" : "连接后查看你的会话";
    ui.list.append(empty);
  }
  for (const conversation of conversations) {
    const button = document.createElement("button");
    button.className = `conversation-item${selected === conversation.id ? " selected" : ""}`;
    button.dataset.conversationId = conversation.id;
    button.dataset.testid = "conversation-item";
    const title = document.createElement("span"); title.textContent = conversation.title;
    const date = document.createElement("small"); date.textContent = new Date(conversation.updatedAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
    button.append(title, date);
    button.addEventListener("click", () => { void loadConversation(conversation.id).catch(showError); });
    ui.list.append(button);
  }
}

function message(role: "user" | "assistant", text: string) {
  const article = document.createElement("article"); article.className = `message ${role}`; article.dataset.role = role;
  const label = document.createElement("div"); label.className = "message-label"; label.textContent = role === "user" ? "你" : "Alice";
  const body = document.createElement("div"); body.className = "message-body"; body.textContent = text;
  article.append(label, body);
  return article;
}

const statusLabels: Record<RunSnapshot["status"], string> = {
  running: "正在处理", completed: "已完成", failed: "执行失败", cancelled: "已停止", limited: "已达到执行上限", interrupted: "后端重启，任务已中断",
};

function toolName(name: string) { return name === "get_backend_time" ? "读取后端时间" : name; }

function runStatus(run: RunSnapshot) {
  if (run.status !== "running") return statusLabels[run.status];
  if (run.activity?.type === "thinking") return "思考中…";
  if (run.activity?.type === "tool") return `正在使用工具：${toolName(run.activity.name)}…`;
  return "正在处理…";
}

function disclosure(key: string, open = false) {
  const details = document.createElement("details");
  details.dataset.disclosureKey = key;
  details.open = open;
  details.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest("summary")?.parentElement === details) {
      details.dataset.userOpen = String(!details.open);
    }
  });
  return details;
}

function runDetails(run: RunSnapshot) {
  const container = document.createElement("div"); container.className = "run-details";
  if (run.policy) {
    const policy = disclosure(`${run.id}:policy`);
    const summary = document.createElement("summary"); summary.textContent = `模型策略 · ${run.policy.name}`;
    const body = document.createElement("p");
    body.textContent = `${run.policy.providerName} · ${run.policy.model} · ${modelParameterSummary(run.policy.parameters)}`;
    policy.append(summary, body); container.append(policy);
  }
  if (run.status !== "running" && run.status !== "completed") {
    const notice = document.createElement("p"); notice.className = "run-notice";
    notice.textContent = `${statusLabels[run.status]}${run.error?.message ? `：${run.error.message}` : ""}`;
    container.append(notice);
  }
  return container;
}

const contentSignatures = new WeakMap<HTMLElement, string>();

function reuseChild(parent: HTMLElement, key: string, signature: string, create: () => HTMLElement): HTMLElement {
  const previous = Array.from(parent.children).find((child): child is HTMLElement => child instanceof HTMLElement && child.dataset.renderKey === key);
  if (previous && contentSignatures.get(previous) === signature) return previous;
  const child = create();
  child.dataset.renderKey = key;
  contentSignatures.set(child, signature);
  return child;
}

/** Keep unchanged nodes attached so selection, focus and nested scroll positions survive updates. */
function reconcileChildren(parent: HTMLElement, children: HTMLElement[]) {
  const retained = new Set<Element>(children);
  for (const child of Array.from(parent.children)) if (!retained.has(child)) child.remove();
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) next = next.nextElementSibling;
    else parent.insertBefore(child, next);
  }
}

function assistantMessage(run: RunSnapshot) {
  const article = reuseChild(ui.messages, `assistant:${run.id}`, run.id, () => {
    const article = message("assistant", "");
    article.querySelector(".message-body")?.remove();
    return article;
  });
  const children = Array.from(article.querySelectorAll<HTMLElement>(":scope > .message-label"));
  let toolIndex = 0;
  for (const part of run.content) {
    if (part.type === "text") {
      if (!part.text) continue;
      children.push(reuseChild(article, `text:${part.turn}:${part.index}`, JSON.stringify(part), () => {
        const body = renderMarkdown(part.text, window.alice); body.classList.add("message-body");
        if (part.incomplete) {
          body.dataset.incomplete = "true";
          const label = document.createElement("div"); label.className = "run-notice"; label.textContent = "以下内容未完成";
          body.prepend(label);
        }
        return body;
      }));
    } else if (part.type === "reasoning") {
      if (!part.text) continue;
      children.push(reuseChild(article, `reasoning:${part.turn}:${part.index}`, JSON.stringify(part), () => {
        const thinking = disclosure(`${run.id}:reasoning:${part.turn}:${part.index}`); thinking.className = "reasoning run-activity";
        const summary = document.createElement("summary"); summary.textContent = part.incomplete ? "思考过程（未完成）" : "思考过程";
        thinking.append(summary, renderMarkdown(part.text, window.alice));
        return thinking;
      }));
    } else {
      const tool = part;
      const key = `tool:${toolIndex++}`;
      children.push(reuseChild(article, key, JSON.stringify(tool), () => {
        const section = disclosure(`${run.id}:${key}`, tool.status === "running"); section.className = "tool-section run-activity";
        const summary = document.createElement("summary"); summary.textContent = "工具活动 · 1"; section.append(summary);
        const card = document.createElement("div"); card.className = `tool-card ${tool.status}`;
        const name = document.createElement("strong"); name.textContent = toolName(tool.name);
        const state = document.createElement("span"); state.textContent = tool.status === "running" ? "进行中" : tool.status === "failed" ? "失败" : "完成";
        const row = document.createElement("div"); row.className = "tool-heading"; row.append(name, state); card.append(row);
        if (tool.output) { const output = document.createElement("pre"); output.textContent = tool.output; card.append(output); }
        section.append(card);
        return section;
      }));
    }
  }
  if (run.status === "running") {
    children.push(reuseChild(article, "progress", runStatus(run), () => {
      const pending = document.createElement("div"); pending.className = "run-progress"; pending.textContent = runStatus(run); return pending;
    }));
  }
  const notice = run.status === "running" || run.status === "completed" ? undefined : [run.status, run.error];
  children.push(reuseChild(article, "details", JSON.stringify([run.policy, notice]), () => runDetails(run)));
  reconcileChildren(article, children);
  return article;
}

function renderMessages() {
  const nearBottom = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight < 100;
  const disclosureStates = new Map<string, boolean>();
  for (const details of ui.messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
    const key = details.dataset.disclosureKey;
    if (key !== undefined && details.dataset.userOpen !== undefined) disclosureStates.set(key, details.dataset.userOpen === "true");
  }
  const children: HTMLElement[] = [];
  ui.title.textContent = detail?.conversation.title ?? "新的灵感，从这里开始";
  if (!detail?.messages.length && !currentRun) {
    const welcome = document.createElement("div"); welcome.className = "welcome";
    const symbol = document.createElement("div"); symbol.className = "welcome-symbol"; symbol.textContent = "✳";
    const heading = document.createElement("h1"); heading.textContent = "有什么想一起完成的？";
    const body = document.createElement("p"); body.textContent = connected ? "开始一段对话，Alice 会在你的后端上思考与执行。" : "连接你的后端，让 Alice 开始工作。";
    const example = document.createElement("button"); example.className = "example"; example.textContent = "读取后端当前时间，计算今天还剩多久";
    example.disabled = !connected;
    example.addEventListener("click", () => { ui.input.value = example.textContent ?? ""; ui.input.focus(); updateControls(); });
    welcome.append(symbol, heading, body, example); children.push(welcome);
  }
  const renderedRuns = new Set<string>();
  for (const item of detail?.messages ?? []) {
    const run = currentRun?.id === item.runId ? currentRun : detail?.runs.find(run => run.id === item.runId);
    if (item.role === "assistant" && run) { children.push(assistantMessage(run)); renderedRuns.add(run.id); }
    else if (item.role === "user") children.push(reuseChild(ui.messages, `user:${item.id}`, item.text, () => message("user", item.text)));
  }
  if (currentRun && !renderedRuns.has(currentRun.id)) {
    children.push(assistantMessage(currentRun));
  }
  reconcileChildren(ui.messages, children);
  for (const details of ui.messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
    const open = disclosureStates.get(details.dataset.disclosureKey ?? "");
    if (open !== undefined) { details.open = open; details.dataset.userOpen = String(open); }
  }
  ui.runStatus.textContent = currentRun ? runStatus(currentRun) : "";
  ui.runStatus.className = currentRun?.status === "running" ? "run-status active" : "run-status";
  if (nearBottom) ui.messages.scrollTop = ui.messages.scrollHeight;
  updateControls();
}

async function refreshConversations() {
  conversations = await unwrap(window.alice.conversations());
  renderConversations();
}

async function loadConversation(id: string) {
  const generation = ++selectionGeneration;
  const next = await unwrap(window.alice.conversation(id));
  if (generation !== selectionGeneration) return;
  selected = id; detail = next;
  const nextRun = next.runs.findLast(run => run.status === "running") ?? next.runs.at(-1);
  if (currentRun?.conversationId !== id) currentRun = undefined;
  acceptRun(nextRun);
  pendingSubmit = undefined;
  showError(); renderConversations(); renderMessages();
  if (currentRun?.status === "running") await unwrap(window.alice.watch(currentRun.id));
}

function showConnectionError(error?: unknown) {
  if (error instanceof StaleBackendResponse) return;
  ui.connectionError.textContent = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  ui.connectionError.hidden = !ui.connectionError.textContent;
}
function connectionFailed(error: unknown) {
  if (error instanceof StaleBackendResponse || ui.disconnected.open) return;
  openSettings(); showConnectionError(error);
}

function developerFeedback(message = "", failed = false) {
  ui.developerFeedback.textContent = message;
  ui.developerFeedback.hidden = !message;
  ui.developerFeedback.dataset.error = String(failed);
}
function resetDeveloperDraft() {
  ui.timeout.value = developerSettings ? String(developerSettings.clientSessionTimeoutSeconds) : "";
  developerFeedback();
}
async function loadDeveloperSettings() {
  if (developerBusy) return;
  const generation = backendGeneration;
  developerBusy = true; developerFeedback(); updateControls();
  try {
    developerSettings = await unwrap(window.alice.developerSettings(), generation);
    resetDeveloperDraft();
  } catch (error) {
    if (generation === backendGeneration) developerFeedback(error instanceof Error ? error.message : "无法读取开发者选项。", true);
  } finally {
    if (generation === backendGeneration) { developerBusy = false; updateControls(); }
  }
}
ui.developerForm.addEventListener("submit", event => {
  event.preventDefault();
  if (developerBusy || !developerSettings || !ui.developerForm.reportValidity()) return;
  const generation = backendGeneration;
  developerBusy = true; developerFeedback(); updateControls();
  void (async () => {
    try {
      developerSettings = await unwrap(window.alice.saveDeveloperSettings({ clientSessionTimeoutSeconds: ui.timeout.valueAsNumber }), generation);
      resetDeveloperDraft();
      developerFeedback("已保存，连接超时立即生效。");
    } catch (error) {
      if (generation === backendGeneration) developerFeedback(error instanceof Error ? error.message : "无法保存开发者选项。", true);
    } finally {
      if (generation === backendGeneration) { developerBusy = false; updateControls(); }
    }
  })();
});
function selectSettingsSection(id: string, focus = false) {
  for (const button of ui.settingsNav.querySelectorAll<HTMLButtonElement>("button[data-section]")) {
    const active = button.dataset.section === id;
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
    const section = element<HTMLElement>(button.getAttribute("aria-controls") ?? "");
    section.hidden = !active;
    if (active && focus) section.querySelector<HTMLElement>("h2")?.focus();
  }
}
function openSettings(resetDraft = false) {
  if (resetDraft) { ui.url.value = savedUrl; showConnectionError(); }
  ui.token.value = "";
  ui.token.placeholder = configured ? "留空使用此后端已保存的令牌" : "输入后端访问令牌";
  if (entered) {
    ui.settingsConnectionSlot.append(ui.connectionForm);
    selectSettingsSection("backend");
    if (!ui.settingsDialog.open) ui.settingsDialog.showModal();
  } else {
    ui.setupConnectionSlot.append(ui.connectionForm);
    if (!ui.dialog.open) ui.dialog.showModal();
  }
  updateControls();
}
function closeSettings() {
  ui.token.value = ""; ui.url.value = savedUrl; showConnectionError();
  modelSettings.discardDraft();
  resetDeveloperDraft();
  ui.settingsDialog.close();
}
async function enterWorkspace(nextInfo: ServerInfo) {
  info = nextInfo; connected = true; configured = true;
  modelSettings.reset();
  developerBusy = false; developerSettings = undefined; resetDeveloperDraft();
  // A backend switch must not carry the previous backend's transient business state.
  selectionGeneration++;
  selected = undefined; detail = undefined; currentRun = undefined; conversations = []; pendingSubmit = undefined; ui.input.value = "";
  ui.token.value = "";
  renderConversations(); renderMessages();
  entered = true; ui.workspace.hidden = false; ui.setup.hidden = true;
  if (ui.dialog.open) ui.dialog.close();
  if (ui.settingsDialog.open) closeSettings();
  ui.settingsCurrentUrl.textContent = savedUrl;
  await refreshConversations();
  if (conversations[0]) await loadConversation(conversations[0].id);
  if (!info.chatPolicy) showError("请先在“设置 → 模型服务 → 功能使用”设置主策略，或单独设置对话策略。");
  ui.input.focus();
}
async function connect(event?: SubmitEvent) {
  event?.preventDefault();
  if (connecting || modelSettings.busy || developerBusy) return;
  connecting = true; updateControls(); showError();
  const generation = ++backendGeneration;
  showConnectionError();
  try {
    const baseUrl = ui.url.value.trim().replace(/\/+$/, "");
    candidateUrl = baseUrl;
    await acceptConnection(await unwrap(window.alice.connect({ baseUrl, token: ui.token.value })));
  } catch (error) { connectionFailed(error); }
  finally { if (generation === backendGeneration) connecting = false; updateControls(); }
}

async function acceptConnection(result: ConnectResult) {
  if (result.status === "occupied") {
    const changed = occupancyId !== undefined && occupancyId !== result.occupancyId;
    occupancyId = result.occupancyId;
    ui.occupiedError.textContent = changed ? "占用此后端的客户端已变化，请重新确认是否踢掉。" : "";
    ui.occupiedError.hidden = !changed;
    if (!ui.dialog.open && !ui.settingsDialog.open) openSettings();
    if (!ui.occupied.open) ui.occupied.showModal();
    return;
  }
  occupancyId = undefined; ui.occupied.close();
  savedUrl = candidateUrl;
  await enterWorkspace(result.info);
}

function clearWorkspace() {
  backendGeneration++; selectionGeneration++;
  connected = false; entered = false; sending = false; connecting = false;
  selected = undefined; detail = undefined; currentRun = undefined; info = undefined;
  conversations = []; pendingSubmit = undefined; occupancyId = undefined;
  ui.input.value = ""; ui.token.value = "";
  modelSettings.reset();
  developerBusy = false; developerSettings = undefined; resetDeveloperDraft();
  ui.occupied.close(); ui.settingsDialog.close(); ui.dialog.close();
  ui.workspace.hidden = true; ui.setup.hidden = false;
  ui.setupConnectionSlot.append(ui.connectionForm);
  showError(); showConnectionError(); renderConversations(); renderMessages();
}

async function cancelConnection() {
  if (connecting) return;
  const generation = backendGeneration;
  connecting = true; updateControls();
  try { await unwrap(window.alice.cancelConnect()); }
  catch (error) { showConnectionError(error); }
  finally {
    if (generation === backendGeneration) { occupancyId = undefined; ui.occupied.close(); connecting = false; }
    updateControls();
  }
}

ui.takeover.addEventListener("click", () => {
  if (connecting || !occupancyId) return;
  const generation = backendGeneration;
  const target = occupancyId;
  connecting = true; updateControls();
  void (async () => {
    try { await acceptConnection(await unwrap(window.alice.takeover(target))); }
    catch (error) {
      if (generation !== backendGeneration) return;
      ui.occupied.close(); occupancyId = undefined; connectionFailed(error);
    }
    finally { if (generation === backendGeneration) connecting = false; updateControls(); }
  })();
});
ui.cancelConnect.addEventListener("click", () => { void cancelConnection(); });
ui.occupied.addEventListener("cancel", event => { event.preventDefault(); void cancelConnection(); });
ui.disconnected.addEventListener("cancel", event => { event.preventDefault(); });
element<HTMLButtonElement>("reconnect").addEventListener("click", () => { ui.disconnected.close(); void initialize(); });
for (const id of ["close-client", "close-setup"]) element<HTMLButtonElement>(id).addEventListener("click", () => { void window.alice.close(); });

async function createConversation() {
  const created = await unwrap(window.alice.createConversation());
  await refreshConversations(); await loadConversation(created.id); ui.input.focus();
}

async function send(event: SubmitEvent) {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (!connected || !text || !info?.chatPolicy || sending || currentRun?.status === "running") return;
  sending = true; showError(); updateControls();
  try {
    if (!selected) await createConversation();
    const conversationId = selected;
    if (!conversationId) throw new Error("请先建立会话。");
    if (!pendingSubmit || pendingSubmit.text !== text || pendingSubmit.conversationId !== conversationId) {
      pendingSubmit = { requestId: crypto.randomUUID(), text, conversationId };
    }
    const { requestId } = pendingSubmit;
    const run = await unwrap(window.alice.submit(conversationId, { requestId, text }));
    pendingSubmit = undefined; ui.input.value = "";
    await loadConversation(conversationId);
    acceptRun(run);
    renderMessages();
    if (run.status === "running") await unwrap(window.alice.watch(run.id));
    await refreshConversations();
  } catch (error) { showError(error); }
  finally { sending = false; updateControls(); }
}

ui.connectionForm.addEventListener("submit", event => { void connect(event); });
ui.openSettings.addEventListener("click", () => { openSettings(true); });
ui.closeSettings.addEventListener("click", () => { if (!connecting && !modelSettings.busy && !developerBusy) closeSettings(); });
ui.dialog.addEventListener("cancel", event => { event.preventDefault(); });
ui.settingsDialog.addEventListener("cancel", event => { event.preventDefault(); if (!connecting && !modelSettings.busy && !developerBusy) closeSettings(); });
for (const button of ui.settingsNav.querySelectorAll<HTMLButtonElement>("button[data-section]")) {
  button.addEventListener("click", () => {
    selectSettingsSection(button.dataset.section ?? "backend", true);
    if (button.dataset.section === "models") void modelSettings.load();
    if (button.dataset.section === "developer") void loadDeveloperSettings();
  });
}
ui.newConversation.addEventListener("click", () => { void createConversation().catch(showError); });
ui.input.addEventListener("input", updateControls);
ui.input.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!ui.send.disabled) ui.form.requestSubmit(); } });
ui.form.addEventListener("submit", event => { void send(event); });
ui.cancel.addEventListener("click", () => {
  if (!currentRun) return;
  const id = currentRun.id;
  void unwrap(window.alice.cancel(id)).then(run => {
    if (run.conversationId !== selected || (currentRun && currentRun.id !== id)) return;
    acceptRun(run); renderMessages();
  }).catch(showError);
});
window.alice.onConnection(connection => {
  if (connection.state === "disconnected") {
    clearWorkspace();
    ui.disconnectedMessage.textContent = connection.message ?? "无法连接后端，请重新连接。";
    if (!ui.disconnected.open) ui.disconnected.showModal();
  }
  connected = connection.state !== "disconnected";
  ui.connectionStatus.textContent = connection.state === "connected" ? "已连接" : connection.state === "reconnecting" ? "重连中" : "未连接";
  ui.connectionStatus.dataset.state = connection.state;
  ui.settingsConnectionStatus.textContent = ui.connectionStatus.textContent;
  ui.settingsConnectionStatus.dataset.state = connection.state;
  ui.connectionDescription.textContent = connection.message ?? (connection.state === "connected" ? "执行与数据保留在后端" : "连接你自己的 Agent 后端");
  updateControls();
});
window.alice.onRun(run => {
  if (run.conversationId !== selected) return;
  acceptRun(run); renderMessages();
  if (run.status !== "running") {
    const id = selected;
    void unwrap(window.alice.conversation(id)).then(next => {
      if (id !== selected) return;
      detail = next; renderMessages();
      return refreshConversations();
    }).catch(showError);
  }
});

async function initialize() {
  let generation = backendGeneration;
  try {
    const settings = await unwrap(window.alice.settings());
    savedUrl = settings.baseUrl; ui.url.value = savedUrl; configured = settings.configured;
    if (settings.configured) {
      generation = ++backendGeneration;
      connecting = true; updateControls();
      const restored = await unwrap(window.alice.restore());
      candidateUrl = savedUrl;
      if (restored) { await acceptConnection(restored); return; }
    }
    openSettings(); if (settings.error) showConnectionError(settings.error);
  } catch (error) { connectionFailed(error); }
  finally { if (generation === backendGeneration) connecting = false; updateControls(); }
}
void initialize();
renderConversations(); renderMessages(); updateControls();
