import { isRunActive, type ServerInfo } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { ChatController, type ChatState } from "./chat-controller.ts";
import { Composer } from "./composer.ts";
import { CompressionSettings } from "./compression-settings.ts";
import { ConnectionPanel } from "./connection-panel.ts";
import { ContextSettings } from "./context-settings.ts";
import { ContextStatus } from "./context-status.ts";
import { ConversationList } from "./conversation-list.ts";
import { DeveloperSettings } from "./developer-settings.ts";
import { MessageList } from "./message-list.ts";
import { ModelSettings } from "./model-settings.ts";
import { RendererSession, StaleBackendResponse } from "./renderer-session.ts";
import { RequestRecords } from "./request-records.ts";
import { element } from "./request-ui.ts";
import { ScheduledTasks } from "./scheduled-tasks.ts";
import { SettingsPanel } from "./settings-panel.ts";
import { WorkspaceSidebar } from "./workspace-sidebar.ts";

declare global { interface Window { alice: DesktopBridge } }

const bridge = window.alice;
const session = new RendererSession();
const workspace = element("workspace");
const setup = element("setup-screen");
const errorBanner = element("error");
let info: ServerInfo | undefined;

const composer = new Composer(
  (text, revision, files) => { void chat.send(text, revision, files); },
  () => { void chat.cancel(); }, showError,
);
const messages = new MessageList(bridge);
const conversations = new ConversationList(
  () => { void chat.create().catch(showError); },
  scope => { void chat.select(scope).catch(showError); },
);
const contextStatus = new ContextStatus(bridge);
const requestRecords = new RequestRecords(bridge);
const chat = new ChatController(bridge, session, {
  change: renderChat,
  selected(scope) {
    if (scope === "persistent-chat") contextSettings.setConversationUsage("persistent-chat");
    else contextSettings.setConversationUsage("session-chat", scope);
    requestRecords.setScope(scope);
    showError(policyHint());
  },
  confirmed: (text, revision) => composer.confirm(text, revision),
  focus: () => composer.focus(),
  requestsChanged: () => { void requestRecords.refresh(); },
  error: showError,
});

const contextSettings = new ContextSettings(bridge, updateSettingsControls, () => composer.draft);
const settings = new SettingsPanel({
  models: new ModelSettings(bridge, refreshInfo, updateSettingsControls),
  context: contextSettings,
  compression: new CompressionSettings(bridge, tokens => contextStatus.setThreshold(tokens), updateSettingsControls),
  developer: new DeveloperSettings(bridge, updateSettingsControls),
}, () => connection.discardDraft());

const connection = new ConnectionPanel(bridge, session, settings, {
  enter: enterWorkspace,
  clear: clearWorkspace,
  startConnecting: () => chat.startConnecting(),
  updateControls: updateChatControls,
});
const scheduledTasks = new ScheduledTasks(bridge, scope => {
  void chat.select(scope).then(() => chat.refreshConversations()).catch(showError);
}, async () => connection.ready && chat.refresh());
const workspaceSidebar = new WorkspaceSidebar(pane => {
  contextSettings.setPanelState(pane === "context" ? "visible" : pane === undefined ? "closed" : "hidden");
  requestRecords.setVisible(pane === "request-records");
  scheduledTasks.setVisible(pane === "scheduled-tasks");
});

function showError(error?: unknown) {
  if (error instanceof StaleBackendResponse) return;
  errorBanner.textContent = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  errorBanner.hidden = !errorBanner.textContent;
}

function policyHint() {
  const persistent = chat.state.selected === "persistent-chat";
  if (persistent ? info?.persistentChatPolicy : info?.chatPolicy) return;
  const feature = persistent ? "常驻对话" : "普通会话";
  return `请先在“设置 → 模型服务 → 功能使用”为${feature}配置首选策略。`;
}

async function refreshInfo() {
  try {
    info = await session.unwrap(bridge.info());
    showError(policyHint());
    updateChatControls();
  } catch (error) { showError(error); throw error; }
}

function updateSettingsControls() {
  connection.updateControls();
}

function updateChatControls() {
  const { connected } = connection;
  conversations.setEnabled(connected && !chat.state.sending);
  composer.updateControls({
    connected, canSend: !policyHint() && chat.canSend, sending: chat.state.sending,
    active: isRunActive(chat.state.currentRun?.status), canCancel: chat.canCancel, uploading: !!chat.state.uploading,
  });
}

function renderChat(state: ChatState, previous?: ChatState) {
  const { selected, detail, currentRun } = state;
  const changed = !previous || previous.selected !== selected;
  if (changed) composer.select(selected);
  if (changed || previous.conversations !== state.conversations) {
    conversations.render(state.conversations, selected);
  }
  if (changed || previous.detail !== detail || previous.currentRun !== currentRun) {
    messages.render(selected, detail, currentRun);
    contextStatus.sync(selected, currentRun);
  }
  updateChatControls();
}

function resetWorkspace() {
  workspaceSidebar.reset();
  settings.reset(connection.connected);
  requestRecords.setScope(undefined);
  composer.reset();
  chat.reset();
  showError();
}

async function enterWorkspace(nextInfo: ServerInfo) {
  info = nextInfo;
  resetWorkspace();
  scheduledTasks.connect();
  workspace.hidden = false;
  setup.hidden = true;
  const generation = session.generation;
  await chat.initialize();
  if (generation !== session.generation) return;
  showError(policyHint());
  composer.focus();
}

function clearWorkspace() {
  info = undefined;
  scheduledTasks.reset();
  resetWorkspace();
  workspace.hidden = true;
  setup.hidden = false;
}

renderChat(chat.state);
updateSettingsControls();
void connection.initialize();
