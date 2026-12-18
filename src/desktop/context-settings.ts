import { ContextUsageSchema, MessageTextSchema } from "../api/contracts.ts";
import type { ContextCatalogItem, ContextConfigValue, ContextProfile, ContextSelection, ContextUsage } from "../api/contracts.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";
import { historyControls } from "./history-settings.ts";
import { ContextDirectory, contextGroups } from "./context-directory.ts";
import { ContextPreviewDialog } from "./context-preview.ts";

const prefixModes = [
  [0, "关"], [1, "临时"], [2, "永久"],
  [3, "间隔超过 30 分钟时临时注入"], [4, "间隔超过 30 分钟时永久注入"],
] as const;
const profileUsages: Record<ContextUsage, string> = {
  "session-chat": "所有普通对话",
  "persistent-chat": "常驻对话",
  "scheduled-task": "定时任务（LLM 对话）",
};

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

function unwrap<T>(result: BridgeResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function feedback(target: HTMLElement, message = "", failed = false) {
  target.textContent = message;
  target.hidden = !message;
  target.dataset.error = String(failed);
}

function profileControl(item: ContextCatalogItem, value: ContextConfigValue | undefined) {
  if (item.kind === "user-prefix" && item.configType === "integer") {
    const input = document.createElement("select");
    for (const [mode, name] of prefixModes) input.add(new Option(name, String(mode)));
    input.value = prefixModes.some(([mode]) => mode === value) ? String(value) : "0";
    return { input, read: () => Number(input.value) };
  }

  const input = document.createElement("input");
  if (item.configType === "boolean") {
    input.type = "checkbox";
    input.value = item.id;
    input.checked = value === true;
    return { input, read: () => input.checked };
  }
  if (item.configType === "integer") {
    input.type = "number";
    input.step = "1";
    input.required = true;
    input.value = typeof value === "number" ? String(value) : "";
    return { input, read: () => input.valueAsNumber };
  }
  input.value = typeof value === "string" ? value : "";
  return { input, read: () => input.value };
}

export class ContextSettings {
  readonly #usageSelect = element<HTMLSelectElement>("context-profile-usage");
  readonly #profileForm = element<HTMLFormElement>("context-profile-form");
  readonly #choices = element<HTMLElement>("context-choices");
  readonly #profileFeedback = element<HTMLElement>("context-profile-feedback");
  readonly #saveSelection = element<HTMLButtonElement>("save-context-profile");
  readonly #previewSelection = element<HTMLButtonElement>("open-context-preview");
  readonly #directory: ContextDirectory;
  readonly #preview: ContextPreviewDialog;
  readonly #readDraft: () => { text: string; files: File[] };
  #readHistory?: () => ContextProfile["history"];
  readonly #bridge: DesktopBridge;
  readonly #saves = new Map<ContextUsage, Promise<BridgeResult<ContextProfile>>>();
  readonly #readers = new Map<string, () => ContextConfigValue>();
  #profileVisible = false;
  #conversationUsage: ContextUsage = "session-chat";
  #conversationId: string | undefined;
  #chosenUsage: ContextUsage | undefined;
  #profileGeneration = 0;
  #profileItems: ContextCatalogItem[] = [];
  #profile: ContextProfile | undefined;

  constructor(bridge: DesktopBridge, onBusyChanged: () => void, readDraft: () => { text: string; files: File[] }) {
    this.#bridge = bridge;
    this.#readDraft = readDraft;
    this.#preview = new ContextPreviewDialog(bridge);
    this.#directory = new ContextDirectory(bridge, onBusyChanged, items => {
      if (this.#profile) {
        const selection = this.#selectedItems();
        this.#profileItems = items;
        this.#renderChoices(selection);
      } else if (this.#profileVisible) void this.#loadProfile();
    });
    for (const usage of ContextUsageSchema.options) this.#usageSelect.add(new Option(profileUsages[usage], usage));
    this.#usageSelect.addEventListener("change", () => {
      const choice = ContextUsageSchema.safeParse(this.#usageSelect.value);
      if (!choice.success) {
        this.#usageSelect.value = this.#usage;
        return;
      }
      this.#chosenUsage = choice.data;
      void this.#loadProfile();
    });
    this.#profileForm.addEventListener("submit", event => { event.preventDefault(); void this.#saveProfile(); });
    this.#previewSelection.addEventListener("click", () => this.#openPreview());
  }

  get busy() { return this.#directory.busy; }
  get #usage(): ContextUsage { return this.#chosenUsage ?? this.#conversationUsage; }

  reset() {
    this.#conversationUsage = "session-chat";
    this.#conversationId = undefined;
    this.#chosenUsage = undefined;
    this.#saves.clear();
    this.#profileVisible = false;
    this.#clearProfile();
    this.discardDraft();
  }

  setConversationUsage(usage: ContextUsage, conversationId?: string): void {
    const previous = this.#usage;
    if (this.#conversationUsage !== usage || this.#conversationId !== conversationId) this.#preview.close();
    this.#conversationUsage = usage;
    this.#conversationId = conversationId;
    if (this.#usage === previous) return;
    if (this.#profileVisible) void this.#loadProfile();
    else this.#clearProfile();
  }

  setPanelState(state: "visible" | "hidden" | "closed"): void {
    this.#profileVisible = state === "visible";
    if (!this.#profileVisible) this.#preview.close();
    if (state === "closed") {
      this.#chosenUsage = undefined;
      this.#clearProfile();
    }
    if (this.#profileVisible && !this.#profile) void this.#loadProfile();
  }

  #clearProfile() {
    this.#preview.close();
    this.#profileGeneration++;
    this.#profile = undefined;
    this.#profileItems = [];
    this.#readers.clear();
    this.#choices.replaceChildren();
    this.#saveSelection.disabled = true;
    this.#previewSelection.disabled = true;
    feedback(this.#profileFeedback);
  }

  async #loadProfile() {
    this.#clearProfile();
    const generation = this.#profileGeneration;
    const usage = this.#usage;
    this.#usageSelect.value = usage;
    feedback(this.#profileFeedback, "正在读取组装规则…");
    try {
      const saving = this.#saves.get(usage);
      if (saving) await saving.catch(() => undefined);
      if (generation !== this.#profileGeneration) return;
      const [items, profile] = await Promise.all([this.#bridge.contextCatalog(), this.#bridge.contextProfile(usage)]);
      if (generation !== this.#profileGeneration) return;
      this.#profileItems = unwrap(items);
      this.#profile = unwrap(profile);
      this.#renderChoices(this.#profile);
      feedback(this.#profileFeedback);
    } catch (error) {
      if (generation === this.#profileGeneration) feedback(this.#profileFeedback, error instanceof Error ? error.message : "无法读取组装规则。", true);
    }
  }

  #renderChoices(selection: ContextSelection) {
    const saving = this.#saves.has(this.#usage);
    this.#readers.clear();
    this.#readHistory = undefined;
    this.#choices.replaceChildren(...contextGroups.map(group => {
      const fieldset = document.createElement("fieldset");
      fieldset.className = "context-choice-group";
      fieldset.dataset.kind = group.kind;
      fieldset.disabled = saving;
      const legend = document.createElement("legend"); legend.textContent = group.label;
      fieldset.append(legend);
      const items = this.#profileItems.filter(item => item.kind === group.kind);
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "context-choice-row";
        const label = document.createElement("label");
        const history = item.kind === "conversation-history" ? selection.history : undefined;
        const { input, read } = profileControl(item, history?.enabled ?? selection.items[item.id]);
        if (!history) this.#readers.set(item.id, read);
        const title = document.createElement("span");
        title.className = "context-choice-content";
        title.id = `context-choice-${item.id}`;
        title.textContent = item.displayName;
        input.setAttribute("aria-labelledby", title.id);
        if (item.configType === "boolean") label.append(input, title);
        else {
          label.className = "context-value-setting";
          label.append(title, input);
        }
        const preview = document.createElement("button");
        preview.type = "button";
        preview.className = "context-choice-preview";
        preview.textContent = "预览";
        preview.setAttribute("aria-label", `预览${item.displayName}`);
        preview.addEventListener("click", () => this.#openPreview(item));
        row.append(label, preview);
        fieldset.append(row);
        if (history && input instanceof HTMLInputElement) {
          const controls = historyControls(input, history);
          this.#readHistory = controls.read;
          fieldset.append(controls.group);
        }
      }
      if (!items.length) {
        const empty = document.createElement("p"); empty.textContent = group.empty; fieldset.append(empty);
      }
      return fieldset;
    }));
    this.#saveSelection.disabled = saving;
    this.#previewSelection.disabled = saving;
  }

  #selectedItems(): ContextSelection {
    return { history: this.#readHistory?.(), items: Object.fromEntries(Array.from(this.#readers, ([id, read]) => [id, read()])) };
  }

  #openPreview(item?: ContextCatalogItem) {
    const profile = this.#profile;
    const usage = this.#usage;
    if (!profile || this.#saves.has(usage) || !this.#profileForm.reportValidity()) return;
    const { items, history } = this.#selectedItems();
    const unsaved = JSON.stringify(history) !== JSON.stringify(profile.history) || Object.entries(items).some(([id, value]) => value !== (profile.items[id] ?? false));
    const needsConversation = !item || item.kind === "conversation-history" || item.kind === "user-prefix";
    const input = {
      usage,
      items, history,
      conversationId: needsConversation && usage === "session-chat" ? this.#conversationId : undefined,
    };
    if (item) {
      this.#preview.open({ ...input, itemId: item.id }, `${item.displayName}预览`, unsaved);
      return;
    }

    const { text: draft, files } = usage === this.#conversationUsage ? this.#readDraft() : { text: "", files: [] };
    const message = draft ? MessageTextSchema.safeParse(draft) : undefined;
    const draftFeedback = message?.success === false
      ? `草稿超出了发送上限。${message.error.issues[0]?.message ?? ""}` : undefined;
    this.#preview.open({ ...input, userMessage: message?.data }, "整体预览", unsaved, draftFeedback, files);
  }

  async #saveProfile() {
    const usage = this.#usage;
    if (!this.#profile || this.#saves.has(usage)) return;
    const generation = this.#profileGeneration;
    const selection = this.#selectedItems();
    let visible: ContextSelection = selection;
    const request = this.#bridge.saveContextProfile(usage, selection);
    this.#saves.set(usage, request);
    feedback(this.#profileFeedback, "正在保存配置…");
    this.#renderChoices(selection);
    try {
      const profile = unwrap(await request);
      if (generation !== this.#profileGeneration) return;
      this.#profile = profile;
      visible = profile;
      feedback(this.#profileFeedback, "已保存。");
    } catch (error) {
      if (generation === this.#profileGeneration) feedback(this.#profileFeedback, error instanceof Error ? error.message : "无法保存组装规则。", true);
    } finally {
      if (this.#saves.get(usage) === request) this.#saves.delete(usage);
      if (generation === this.#profileGeneration) this.#renderChoices(visible);
    }
  }

  // The settings dialog owns only the directory draft. The sidebar has a separate lifetime.
  discardDraft() { this.#directory.discard(); }
  load() { return this.#directory.load(); }
}
