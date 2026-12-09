import type { DesktopBridge, BridgeResult, ConnectResult, RunReference } from "./bridge.ts";
import { isRunActive, MessageTextSchema } from "../api/contracts.ts";
import type { ChatMessage, DeveloperSettings, Conversation, ExecutionSnapshot, ServerInfo } from "../api/contracts.ts";
import { reconcileChildren, reuseChild } from "./dom-reconcile.ts";
import { ModelSettings } from "./model-settings.ts";
import { ContextSettings } from "./context-settings.ts";
import { RequestRecords } from "./request-records.ts";
import { ScheduledTasks } from "./scheduled-tasks.ts";
import { WorkspaceSidebar } from "./workspace-sidebar.ts";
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
  persistentChat: element<HTMLButtonElement>("persistent-chat"),
  messages: element<HTMLElement>("messages"), title: element<HTMLElement>("conversation-title"),
  form: element<HTMLFormElement>("message-form"), input: element<HTMLTextAreaElement>("message-input"),
  send: element<HTMLButtonElement>("send"), cancel: element<HTMLButtonElement>("cancel"),
  runStatus: element<HTMLElement>("run-status"), error: element<HTMLElement>("error"),
};
const persistentChat = Symbol("persistent-chat");
type ChatTarget = string | typeof persistentChat;
interface ChatView {
  title: string;
  messages: ChatMessage[];
  runs: ExecutionSnapshot[];
}
interface PendingSubmit {
  requestId: string;
  revision: number;
}

let connected = false;
let info: ServerInfo | undefined;
let conversations: Conversation[] = [];
let selected: ChatTarget | undefined;
let detail: ChatView | undefined;
let currentRun: ExecutionSnapshot | undefined;
let loadingChat = false;
let sending = false;
let connecting = false;
let configured = false;
let entered = false;
let savedUrl = "";
let selectionGeneration = 0;
let backendGeneration = 0;
let historyGeneration = 0;
let conversationsGeneration = 0;
let draftRevision = 0;
const pendingSubmits = new Map<ChatTarget, Map<string, PendingSubmit>>();
const pendingCancels = new Set<string>();
let occupancyId: string | undefined;
let candidateUrl = "";
let developerBusy = false;
let developerSettings: DeveloperSettings | undefined;
const modelSettings = new ModelSettings(window.alice, async () => {
  try {
    info = await unwrap(window.alice.info());
    showError(policyHint());
    updateControls();
  }
  catch (error) { showError(error); throw error; }
}, updateControls);
const contextSettings = new ContextSettings(window.alice, updateControls, () => ui.input.value.trim());
const requestRecords = new RequestRecords(window.alice);
const scheduledTasks = new ScheduledTasks(window.alice, scope => {
  void loadChat(scope === "persistent-chat" ? persistentChat : scope).then(refreshConversations).catch(showError);
}, refreshScheduledChats);
const workspaceSidebar = new WorkspaceSidebar(pane => {
  contextSettings.setPanelState(pane === "context" ? "visible" : pane === undefined ? "closed" : "hidden");
  requestRecords.setVisible(pane === "request-records");
  scheduledTasks.setVisible(pane === "scheduled-tasks");
});

// Requests can arrive in a different order. Terminal snapshots are final.
function acceptRun(next: ExecutionSnapshot | undefined) {
  if (next && currentRun?.id === next.id) {
    if ((!isRunActive(currentRun.status) && isRunActive(next.status)) || next.updatedAt < currentRun.updatedAt) next = currentRun;
  }
  currentRun = next;
  if (!detail || !next) return;
  const index = detail.runs.findIndex(run => run.id === next.id);
  if (index === -1) detail.runs.push(next);
  else detail.runs[index] = next;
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
function policyHint() {
  const isPersistent = selected === persistentChat;
  const policy = isPersistent ? info?.persistentChatPolicy : info?.chatPolicy;
  if (policy) return;
  const feature = isPersistent ? "常驻对话" : "普通会话";
  return `请先在“设置 → 模型服务 → 功能使用”为${feature}配置首选策略。`;
}
function runScope(target: ChatTarget): RunReference["scope"] {
  return target === persistentChat ? "persistent-chat" : "conversation";
}

function pendingCancelKey(target: ChatTarget, id: string): string {
  return `${backendGeneration}:${runScope(target)}:${id}`;
}

function updateControls() {
  const active = isRunActive(currentRun?.status);
  ui.send.disabled = !connected || !!policyHint() || !ui.input.value.trim() || active || sending || loadingChat;
  ui.cancel.hidden = !active;
  ui.cancel.disabled = !connected || loadingChat || selected === undefined || currentRun?.status !== "running" || pendingCancels.has(pendingCancelKey(selected, currentRun.id));
  ui.input.disabled = !connected;
  ui.newConversation.disabled = !connected || sending;
  ui.persistentChat.disabled = !connected || sending;
  ui.connect.disabled = connecting || modelSettings.busy || contextSettings.busy || developerBusy || ui.occupied.open;
  ui.takeover.disabled = connecting; ui.cancelConnect.disabled = connecting;
  ui.closeSetup.hidden = entered;
  ui.url.disabled = connecting; ui.token.disabled = connecting;
  ui.closeSettings.disabled = connecting || modelSettings.busy || contextSettings.busy || developerBusy;
  ui.timeout.disabled = developerBusy || !developerSettings;
  ui.saveDeveloper.disabled = developerBusy || !developerSettings;
  ui.connect.textContent = connecting ? "连接中…" : entered ? "保存并连接" : "连接并进入";
  for (const button of ui.settingsNav.querySelectorAll<HTMLButtonElement>("button")) button.disabled = connecting || contextSettings.busy || developerBusy;
  for (const button of ui.list.querySelectorAll<HTMLButtonElement>("button")) button.disabled = !connected || sending;
}

function renderConversations() {
  ui.persistentChat.classList.toggle("selected", selected === persistentChat);
  ui.persistentChat.setAttribute("aria-current", String(selected === persistentChat));
  if (!conversations.length) {
    const empty = document.createElement("p"); empty.className = "list-empty"; empty.textContent = connected ? "开始第一段对话" : "连接后查看你的会话";
    ui.list.replaceChildren(empty);
    return;
  }

  const focused = document.activeElement;
  const existing = new Map(Array.from(ui.list.querySelectorAll<HTMLButtonElement>("button[data-conversation-id]"),
    button => [button.dataset.conversationId, button] as const));
  const buttons = conversations.map(conversation => {
    const previous = existing.get(conversation.id);
    const button = previous ?? document.createElement("button");
    const title = previous?.firstElementChild ?? document.createElement("span");
    const date = previous?.lastElementChild ?? document.createElement("small");
    if (!previous) {
      button.className = "conversation-item";
      button.dataset.conversationId = conversation.id;
      button.dataset.testid = "conversation-item";
      button.append(title, date);
      button.addEventListener("click", () => { void loadChat(conversation.id).catch(showError); });
    }
    button.classList.toggle("selected", selected === conversation.id);
    button.disabled = !connected || sending;
    if (title.textContent !== conversation.title) title.textContent = conversation.title;
    const dateLabel = new Date(conversation.updatedAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
    if (date.textContent !== dateLabel) date.textContent = dateLabel;
    return button;
  });
  reconcileChildren(ui.list, buttons);
  if (focused instanceof HTMLButtonElement && !focused.disabled && ui.list.contains(focused) && document.activeElement !== focused) {
    focused.focus({ preventScroll: true });
  }
}

function message(role: "user" | "assistant", text: string, author?: string) {
  const article = document.createElement("article"); article.className = `message ${role}`; article.dataset.role = role;
  const label = document.createElement("div"); label.className = "message-label"; label.textContent = author ?? (role === "user" ? "你" : "Alice");
  const body = document.createElement("div"); body.className = "message-body"; body.textContent = text;
  article.append(label, body);
  return article;
}

const statusLabels: Record<ExecutionSnapshot["status"], string> = {
  running: "正在处理", cancelling: "正在停止…", completed: "已完成", failed: "执行失败", cancelled: "已停止", limited: "已达到执行上限", interrupted: "后端重启，任务已中断",
};

function toolName(name: string) { return name === "get_backend_time" ? "读取后端时间" : name; }

function runStatus(run: ExecutionSnapshot) {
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

type ToolContent = Extract<ExecutionSnapshot["content"][number], { type: "tool" }>;
const toolStatusLabels = { running: "进行中", completed: "完成", failed: "失败", skipped: "已取消，未执行", unknown: "结果未知" };

function toolMetadata(tool: ToolContent) {
  const details = document.createElement("dl"); details.className = "tool-metadata";
  const times = [["登记时间", tool.registeredAt], ["开始时间", tool.startedAt], ["结束时间", tool.finishedAt]] as const;
  for (const [label, timestamp] of times) {
    if (timestamp === undefined) continue;
    const date = new Date(timestamp);
    const iso = date.toJSON();
    if (iso === null) continue;
    const term = document.createElement("dt"); term.textContent = label;
    const description = document.createElement("dd");
    const time = document.createElement("time"); time.dateTime = iso; time.textContent = date.toLocaleString("zh-CN");
    description.append(time); details.append(term, description);
  }
  if (tool.arguments) {
    const term = document.createElement("dt"); term.textContent = "参数";
    const description = document.createElement("dd");
    const args = document.createElement("pre"); args.textContent = tool.arguments;
    description.append(args); details.append(term, description);
  }
  return details;
}

function toolSection(tool: ToolContent, key: string) {
  const unknown = tool.status === "unknown";
  const section = disclosure(key, tool.status === "running" || unknown); section.className = "tool-section run-activity";
  const summary = document.createElement("summary");
  const name = toolName(tool.name);
  const status = toolStatusLabels[tool.status];
  summary.textContent = unknown || tool.status === "skipped" ? `${name} · ${status}` : "工具活动 · 1";
  if (unknown) {
    const warning = document.createElement("span"); warning.className = "tool-warning";
    warning.textContent = "请先核对实际结果，再决定下一步。";
    summary.append(warning);
  }

  const card = document.createElement("div"); card.className = `tool-card ${tool.status}`;
  const title = document.createElement("strong"); title.textContent = name;
  const state = document.createElement("span"); state.textContent = status;
  const row = document.createElement("div"); row.className = "tool-heading"; row.append(title, state); card.append(row);
  if (unknown) card.append(toolMetadata(tool));
  if (tool.output) { const output = document.createElement("pre"); output.textContent = tool.output; card.append(output); }
  section.append(summary, card);
  return section;
}

function displayRunContent(content: ExecutionSnapshot["content"]): ExecutionSnapshot["content"] {
  const blocks: ExecutionSnapshot["content"] = [];
  for (const [index, part] of content.entries()) {
    const previous = content[index - 1];
    const block = blocks.at(-1);
    // Consecutive parts of the same kind form one Markdown document within a model message.
    if (part.type !== "tool" && previous?.type === part.type && block?.type === part.type
      && part.turn === previous.turn && part.index === previous.index + 1 && part.incomplete === previous.incomplete) {
      block.text += part.text;
    } else blocks.push({ ...part });
  }
  return blocks;
}

function assistantMessage(run: ExecutionSnapshot) {
  const article = reuseChild(ui.messages, `assistant:${run.id}`, run.id, () => {
    const article = message("assistant", "");
    article.querySelector(".message-body")?.remove();
    return article;
  });
  const children = Array.from(article.querySelectorAll<HTMLElement>(":scope > .message-label"));
  let toolIndex = 0;
  for (const part of displayRunContent(run.content)) {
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
      const key = `tool:${toolIndex++}`;
      children.push(reuseChild(article, key, JSON.stringify(part), () => toolSection(part, `${run.id}:${key}`)));
    }
  }
  if (isRunActive(run.status)) {
    children.push(reuseChild(article, "progress", runStatus(run), () => {
      const pending = document.createElement("div"); pending.className = "run-progress"; pending.textContent = runStatus(run); return pending;
    }));
  } else if (run.status !== "completed") {
    const text = `${statusLabels[run.status]}${run.error?.message ? `：${run.error.message}` : ""}`;
    children.push(reuseChild(article, "notice", text, () => {
      const notice = document.createElement("p"); notice.className = "run-notice"; notice.textContent = text;
      return notice;
    }));
  }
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
  ui.title.textContent = detail?.title ?? "新的灵感，从这里开始";
  if (!detail?.messages.length && !currentRun) {
    const welcome = document.createElement("div"); welcome.className = "welcome";
    const symbol = document.createElement("div"); symbol.className = "welcome-symbol"; symbol.textContent = "✳";
    const heading = document.createElement("h1"); heading.textContent = "有什么想一起完成的？";
    const body = document.createElement("p"); body.textContent = connected ? "开始一段对话，Alice 会在你的后端上思考与执行。" : "连接你的后端，让 Alice 开始工作。";
    const example = document.createElement("button"); example.className = "example"; example.textContent = "读取后端当前时间，计算今天还剩多久";
    example.disabled = !connected;
    example.addEventListener("click", () => { ui.input.value = example.textContent ?? ""; draftRevision++; ui.input.focus(); updateControls(); });
    welcome.append(symbol, heading, body, example); children.push(welcome);
  }
  const runs = new Map(detail?.runs.map(run => [run.id, run]));
  if (currentRun) runs.set(currentRun.id, currentRun);
  const renderedRuns = new Set<string>();
  for (const item of detail?.messages ?? []) {
    const run = runs.get(item.runId);
    if (item.role === "assistant" && run) { children.push(assistantMessage(run)); renderedRuns.add(run.id); }
    else if (item.role === "user") {
      const scheduled = run?.scheduledTask;
      const author = scheduled ? `定时任务 · ${scheduled.planName}` : undefined;
      children.push(reuseChild(ui.messages, `user:${item.id}`, JSON.stringify([item.text, author]), () => message("user", item.text, author)));
    }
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
  ui.runStatus.className = isRunActive(currentRun?.status) ? "run-status active" : "run-status";
  if (nearBottom) ui.messages.scrollTop = ui.messages.scrollHeight;
  updateControls();
}

async function refreshConversations(): Promise<boolean> {
  const generation = ++conversationsGeneration;
  const next = await unwrap(window.alice.conversations());
  if (generation !== conversationsGeneration) return false;
  conversations = next;
  renderConversations();
  return true;
}

function confirmSubmissions(target: ChatTarget, runs: ExecutionSnapshot[]) {
  const drafts = pendingSubmits.get(target);
  if (!drafts) return;
  const confirmed = new Set(runs.map(run => run.requestId));
  for (const [text, { requestId, revision }] of drafts) {
    if (!confirmed.has(requestId)) continue;
    drafts.delete(text);
    if (selected === target && revision === draftRevision && ui.input.value.trim() === text) ui.input.value = "";
  }
  if (!drafts.size) pendingSubmits.delete(target);
}

function assistantEntry(run: ExecutionSnapshot): ChatMessage {
  return {
    id: `assistant:${run.id}`, runId: run.id, role: "assistant",
    createdAt: run.messageCreatedAt ?? run.finishedAt ?? run.createdAt,
  };
}

function userEntry(target: ChatTarget, run: ExecutionSnapshot, text: string): ChatMessage {
  return { id: target === persistentChat ? run.requestId : run.id, runId: run.id, role: "user", text, createdAt: run.createdAt };
}

async function readChat(target: ChatTarget): Promise<ChatView> {
  if (target !== persistentChat) {
    const { conversation, messages, runs } = await unwrap(window.alice.conversation(target));
    return { title: conversation.title, messages: [...messages], runs: [...runs] };
  }
  const { entries } = await unwrap(window.alice.persistentChat());
  const messages = entries.flatMap(({ text, run }) => [userEntry(target, run, text), assistantEntry(run)]);
  return { title: "常驻对话", messages, runs: entries.map(entry => entry.run) };
}

function acceptHistory(target: ChatTarget, next: ChatView): boolean {
  confirmSubmissions(target, next.runs);
  // A history request can precede the receipt of a newer submission.
  if (currentRun && !next.runs.some(run => run.id === currentRun?.id)) return false;
  detail = next;
  acceptRun(next.runs.findLast(run => isRunActive(run.status)) ?? next.runs.at(-1));
  if (currentRun && !next.messages.some(item => item.runId === currentRun?.id && item.role === "assistant")) {
    next.messages.push(assistantEntry(currentRun));
  }
  return true;
}

function watchChat(target: ChatTarget) {
  const watched = currentRun && isRunActive(currentRun.status) ? { scope: runScope(target), id: currentRun.id } : undefined;
  return unwrap(window.alice.watch(watched));
}

async function refreshChat(target: ChatTarget, background = false): Promise<boolean> {
  const generation = ++historyGeneration;
  const selection = selectionGeneration;
  const isCurrent = () => generation === historyGeneration && selection === selectionGeneration && target === selected;
  try {
    const next = await readChat(target);
    if (!isCurrent()) return false;
    const previousRun = currentRun?.id;
    if (!acceptHistory(target, next)) return false;
    renderMessages();
    if (currentRun?.id !== previousRun) {
      if (isRunActive(currentRun?.status)) await watchChat(target);
      else if (background) void requestRecords.refresh();
    }
    if (!background && target !== persistentChat) await refreshConversations();
    return isCurrent();
  } catch (error) {
    if (!background && isCurrent()) showError(error);
    return false;
  }
}

async function refreshScheduledChats(): Promise<boolean> {
  if (!entered || !connected || connecting || loadingChat) return false;
  const target = selected;
  const [listRefreshed, chatRefreshed] = await Promise.all([refreshConversations(), target === undefined || refreshChat(target, true)]);
  return listRefreshed && chatRefreshed;
}

async function loadChat(target: ChatTarget) {
  const generation = ++selectionGeneration;
  loadingChat = true;
  updateControls();
  try {
    const next = await readChat(target);
    if (generation !== selectionGeneration) return;
    const changed = selected !== target;
    if (changed) {
      currentRun = undefined;
      ui.messages.replaceChildren();
    }
    selected = target;
    contextSettings.setConversationUsage(target === persistentChat ? "persistent-chat" : "session-chat", typeof target === "string" ? target : undefined);
    requestRecords.setScope(target === persistentChat ? "persistent-chat" : target);
    acceptHistory(target, next);
    showError(policyHint());
    renderConversations();
    renderMessages();
    if (changed) ui.messages.scrollTop = ui.messages.scrollHeight;
    await watchChat(target);
  } catch (error) {
    if (generation === selectionGeneration) throw error;
  } finally {
    if (generation === selectionGeneration) {
      loadingChat = false;
      updateControls();
    }
  }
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
  contextSettings.discardDirectory();
  resetDeveloperDraft();
  ui.settingsDialog.close();
}
async function enterWorkspace(nextInfo: ServerInfo) {
  info = nextInfo; connected = true; configured = true;
  modelSettings.reset();
  workspaceSidebar.reset();
  contextSettings.reset();
  requestRecords.setScope(undefined);
  scheduledTasks.connect();
  developerBusy = false; developerSettings = undefined; resetDeveloperDraft();
  // A backend switch must not carry the previous backend's transient business state.
  const initialSelection = ++selectionGeneration;
  loadingChat = false; sending = false;
  selected = undefined; detail = undefined; currentRun = undefined; conversations = []; pendingSubmits.clear(); ui.input.value = "";
  ui.token.value = "";
  renderConversations(); renderMessages();
  entered = true; ui.workspace.hidden = false; ui.setup.hidden = true;
  if (ui.dialog.open) ui.dialog.close();
  if (ui.settingsDialog.open) closeSettings();
  ui.settingsCurrentUrl.textContent = savedUrl;
  await refreshConversations();
  if (initialSelection === selectionGeneration && conversations[0]) await loadChat(conversations[0].id);
  showError(policyHint());
  ui.input.focus();
}
async function connect(event?: SubmitEvent) {
  event?.preventDefault();
  if (connecting || modelSettings.busy || contextSettings.busy || developerBusy) return;
  connecting = true; sending = false; updateControls(); showError();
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
  connected = false; entered = false; sending = false; connecting = false; loadingChat = false;
  selected = undefined; detail = undefined; currentRun = undefined; info = undefined;
  conversations = []; pendingSubmits.clear(); occupancyId = undefined;
  ui.input.value = ""; ui.token.value = "";
  modelSettings.reset();
  workspaceSidebar.reset();
  contextSettings.reset();
  requestRecords.setScope(undefined);
  scheduledTasks.reset();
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
  const generation = selectionGeneration;
  const created = await unwrap(window.alice.createConversation());
  await refreshConversations();
  if (generation !== selectionGeneration) return;
  await loadChat(created.id);
  ui.input.focus();
  return created.id;
}

async function send(event: SubmitEvent) {
  event.preventDefault();
  const text = ui.input.value.trim();
  if (!connected || !text || policyHint() || sending || loadingChat || isRunActive(currentRun?.status)) return;
  const message = MessageTextSchema.safeParse(text);
  if (!message.success) return showError(message.error.issues[0]?.message ?? "消息正文无效。");
  const generation = backendGeneration;
  const revision = draftRevision;
  let target = selected;
  sending = true; showError(); updateControls();
  try {
    target ??= await createConversation();
    if (generation !== backendGeneration || selected !== target) return;
    if (target === undefined) throw new Error("请先建立会话。");
    const selection = selectionGeneration;
    const drafts = pendingSubmits.get(target) ?? new Map<string, PendingSubmit>();
    const requestId = drafts.get(text)?.requestId ?? crypto.randomUUID();
    drafts.set(text, { requestId, revision });
    pendingSubmits.set(target, drafts);
    const input = { requestId, text: message.data };
    const run = await unwrap(target === persistentChat ? window.alice.submitPersistentChat(input) : window.alice.submit(target, input), generation);
    if (run.requestId !== requestId) throw new Error("后端返回的提交结果与请求不匹配。");
    confirmSubmissions(target, [run]);
    if (selection !== selectionGeneration || selected !== target || !detail) return;
    for (const message of [userEntry(target, run, text), assistantEntry(run)]) {
      if (!detail.messages.some(item => item.runId === run.id && item.role === message.role)) detail.messages.push(message);
    }
    acceptRun(run);
    renderMessages();
    void watchChat(target).catch(error => { if (selection === selectionGeneration) showError(error); });
    void refreshChat(target);
  } catch (error) { if (generation === backendGeneration && selected === target) showError(error); }
  finally { if (generation === backendGeneration) { sending = false; updateControls(); } }
}

ui.connectionForm.addEventListener("submit", event => { void connect(event); });
ui.openSettings.addEventListener("click", () => { openSettings(true); });
ui.closeSettings.addEventListener("click", () => { if (!ui.closeSettings.disabled) closeSettings(); });
ui.dialog.addEventListener("cancel", event => { event.preventDefault(); });
ui.settingsDialog.addEventListener("cancel", event => { event.preventDefault(); if (!ui.closeSettings.disabled) closeSettings(); });
for (const button of ui.settingsNav.querySelectorAll<HTMLButtonElement>("button[data-section]")) {
  button.addEventListener("click", () => {
    selectSettingsSection(button.dataset.section ?? "backend", true);
    if (button.dataset.section === "models") void modelSettings.load();
    if (button.dataset.section === "context") void contextSettings.loadDirectory();
    if (button.dataset.section === "developer") void loadDeveloperSettings();
  });
}
ui.newConversation.addEventListener("click", () => { void createConversation().catch(showError); });
ui.persistentChat.addEventListener("click", () => { void loadChat(persistentChat).catch(showError); });
ui.input.addEventListener("input", () => { draftRevision++; updateControls(); });
ui.input.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!ui.send.disabled) ui.form.requestSubmit(); } });
ui.form.addEventListener("submit", event => { void send(event); });
ui.cancel.addEventListener("click", () => {
  const target = selected;
  if (!currentRun || target === undefined || ui.cancel.disabled) return;
  const id = currentRun.id;
  const key = pendingCancelKey(target, id);
  pendingCancels.add(key);
  updateControls();
  void unwrap(window.alice.cancel({ scope: runScope(target), id })).then(run => {
    if (selected !== target || currentRun?.id !== id) return;
    acceptRun(run); renderMessages();
  }).catch(showError).finally(() => {
    pendingCancels.delete(key);
    updateControls();
  });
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
window.alice.onRun(({ scope, run }) => {
  const target = selected;
  if (target === undefined || scope !== runScope(target) || run.id !== currentRun?.id) return;
  acceptRun(run); renderMessages();
  if (!isRunActive(run.status)) {
    void requestRecords.refresh();
    void refreshChat(target);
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
