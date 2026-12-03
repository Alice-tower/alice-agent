import { ContextCatalogEditSchema } from "../api/contracts.ts";
import type { ContextCatalogEdit, ContextCatalogItem, ContextConfigValue, ContextProfile, ContextSelection, ContextUsage } from "../api/contracts.ts";
import type { ModelRequestScope } from "../api/contracts.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";
import { RequestRecords } from "./request-records.ts";

const groups = [
  { kind: "system-prompt", label: "系统提示词", empty: "暂无提示词" },
  { kind: "conversation-history", label: "会话历史", empty: "暂无规则" },
  { kind: "user-prefix", label: "用户消息前置", empty: "暂无前置项" },
  { kind: "tool", label: "可用工具", empty: "暂无工具" },
] as const;
const fixedPositionLabel = "固定在系统提示之后";
const prefixModes = [
  [0, "关"], [1, "临时"], [2, "永久"],
  [3, "间隔超过 30 分钟时临时注入"], [4, "间隔超过 30 分钟时永久注入"],
] as const;
const sidebarTabs = ["context", "requests"] as const;
type SidebarTab = typeof sidebarTabs[number];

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

function compareItems(a: ContextCatalogItem, b: ContextCatalogItem) {
  if (a.fixedPosition !== b.fixedPosition) return a.fixedPosition ? 1 : -1;
  return (a.fixedPosition ? 0 : a.sortOrder - b.sortOrder) || a.id.localeCompare(b.id, "en");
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
  readonly #toggle = element<HTMLButtonElement>("open-context");
  readonly #panel = element<HTMLElement>("context-sidebar");
  readonly #tabs = {
    context: { button: element<HTMLButtonElement>("context-tab"), pane: element("context-pane") },
    requests: { button: element<HTMLButtonElement>("request-records-tab"), pane: element("request-records-pane") },
  };
  readonly #requests: RequestRecords;
  readonly #scope = element<HTMLElement>("context-scope");
  readonly #profileForm = element<HTMLFormElement>("context-profile-form");
  readonly #choices = element<HTMLElement>("context-choices");
  readonly #profileFeedback = element<HTMLElement>("context-profile-feedback");
  readonly #saveSelection = element<HTMLButtonElement>("save-context-profile");
  readonly #directory = element<HTMLElement>("context-catalog");
  readonly #directoryFeedback = element<HTMLElement>("context-catalog-feedback");
  readonly #bridge: DesktopBridge;
  readonly #onBusyChanged: () => void;
  readonly #saves = new Map<ContextUsage, Promise<BridgeResult<ContextProfile>>>();
  readonly #readers = new Map<string, () => ContextConfigValue>();
  #tab: SidebarTab = "context";
  #usage: ContextUsage = "session-chat";
  #profileGeneration = 0;
  #directoryGeneration = 0;
  #profileItems: ContextCatalogItem[] = [];
  #directoryItems: ContextCatalogItem[] = [];
  #profile: ContextProfile | undefined;
  #savingItem = false;

  constructor(bridge: DesktopBridge, onBusyChanged: () => void) {
    this.#bridge = bridge;
    this.#onBusyChanged = onBusyChanged;
    this.#requests = new RequestRecords(bridge);
    this.#toggle.addEventListener("click", () => this.#setOpen(Boolean(this.#panel.hidden)));
    element<HTMLButtonElement>("close-context").addEventListener("click", () => this.#setOpen(false));
    this.#profileForm.addEventListener("submit", event => { event.preventDefault(); void this.#saveProfile(); });
    for (const tab of sidebarTabs) {
      const { button } = this.#tabs[tab];
      button.addEventListener("click", () => this.#selectTab(tab));
      button.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? "context" : event.key === "End" ? "requests" : tab === "context" ? "requests" : "context";
        this.#selectTab(next);
        this.#tabs[next].button.focus();
      });
    }
  }

  get busy() { return this.#savingItem; }

  reset() {
    this.#usage = "session-chat";
    this.#saves.clear();
    this.#savingItem = false;
    this.#setOpen(false);
    this.#selectTab("context");
    this.#requests.setScope(undefined);
    this.discardDirectory();
  }

  setUsage(usage: ContextUsage) {
    if (this.#usage === usage) return;
    this.#usage = usage;
    if (!this.#panel.hidden && this.#tab === "context") void this.#loadProfile();
    else this.#clearProfile();
  }

  setRequestScope(scope: ModelRequestScope): void { this.#requests.setScope(scope); }
  refreshRequestRecords(): void { void this.#requests.refresh(); }

  #selectTab(tab: SidebarTab): void {
    this.#tab = tab;
    for (const name of sidebarTabs) {
      const { button, pane } = this.#tabs[name];
      button.setAttribute("aria-selected", String(name === tab));
      button.tabIndex = name === tab ? 0 : -1;
      pane.hidden = name !== tab;
    }
    this.#requests.setVisible(!this.#panel.hidden && tab === "requests");
    if (!this.#panel.hidden && tab === "context" && !this.#profile) void this.#loadProfile();
  }

  #setOpen(open: boolean) {
    const wasOpen = !this.#panel.hidden;
    this.#panel.hidden = !open;
    this.#toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      this.#selectTab(this.#tab);
      this.#tabs[this.#tab].button.focus();
    } else {
      this.#requests.setVisible(false);
      this.#clearProfile();
      if (wasOpen) this.#toggle.focus();
    }
  }

  #clearProfile() {
    this.#profileGeneration++;
    this.#profile = undefined;
    this.#profileItems = [];
    this.#readers.clear();
    this.#choices.replaceChildren();
    this.#saveSelection.disabled = true;
    feedback(this.#profileFeedback);
  }

  async #loadProfile() {
    this.#clearProfile();
    const generation = this.#profileGeneration;
    const usage = this.#usage;
    this.#scope.textContent = usage === "session-chat" ? "适用于所有普通对话" : "适用于常驻对话";
    feedback(this.#profileFeedback, "正在读取上下文配置…");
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
      if (generation === this.#profileGeneration) feedback(this.#profileFeedback, error instanceof Error ? error.message : "无法读取上下文配置。", true);
    }
  }

  #renderChoices(selection: ContextSelection) {
    const saving = this.#saves.has(this.#usage);
    this.#readers.clear();
    this.#choices.replaceChildren(...groups.map(group => {
      const fieldset = document.createElement("fieldset");
      fieldset.className = "context-choice-group";
      fieldset.dataset.kind = group.kind;
      fieldset.disabled = saving;
      const legend = document.createElement("legend"); legend.textContent = group.label;
      fieldset.append(legend);
      const items = this.#profileItems.filter(item => item.kind === group.kind).sort(compareItems);
      for (const item of items) {
        const label = document.createElement("label");
        const { input, read } = profileControl(item, selection.items[item.id]);
        this.#readers.set(item.id, read);
        const content = document.createElement("span"); content.className = "context-choice-content";
        const title = document.createElement("span"); title.id = `context-choice-${item.id}`; title.textContent = item.displayName;
        input.setAttribute("aria-labelledby", title.id);
        content.append(title);
        const details = [item.description, item.fixedPosition ? `${fixedPositionLabel}。` : undefined].filter(Boolean).join(" ");
        if (details) {
          const description = document.createElement("small");
          description.id = `context-description-${item.id}`; description.textContent = details;
          input.setAttribute("aria-describedby", description.id);
          content.append(description);
        }
        if (item.configType === "boolean") label.append(input, content);
        else {
          label.className = "context-value-setting";
          label.append(content, input);
        }
        fieldset.append(label);
      }
      if (!items.length) {
        const empty = document.createElement("p"); empty.textContent = group.empty; fieldset.append(empty);
      }
      return fieldset;
    }));
    this.#saveSelection.disabled = saving;
  }

  #selectedItems(): ContextSelection {
    return { items: Object.fromEntries(Array.from(this.#readers, ([id, read]) => [id, read()])) };
  }

  async #saveProfile() {
    if (!this.#profile || this.#saves.has(this.#usage)) return;
    const generation = this.#profileGeneration;
    const usage = this.#usage;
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
      feedback(this.#profileFeedback, "已保存，下次发送时生效。");
    } catch (error) {
      if (generation === this.#profileGeneration) feedback(this.#profileFeedback, error instanceof Error ? error.message : "无法保存上下文配置。", true);
    } finally {
      if (this.#saves.get(usage) === request) this.#saves.delete(usage);
      if (generation === this.#profileGeneration) this.#renderChoices(visible);
    }
  }

  discardDirectory() {
    this.#directoryGeneration++;
    this.#directoryItems = [];
    this.#directory.replaceChildren();
    feedback(this.#directoryFeedback);
  }

  async loadDirectory() {
    if (this.#savingItem) return;
    this.discardDirectory();
    const generation = this.#directoryGeneration;
    feedback(this.#directoryFeedback, "正在读取上下文目录…");
    try {
      const result = await this.#bridge.contextCatalog();
      if (generation !== this.#directoryGeneration) return;
      this.#directoryItems = unwrap(result);
      this.#renderDirectory();
      feedback(this.#directoryFeedback);
    } catch (error) {
      if (generation === this.#directoryGeneration) feedback(this.#directoryFeedback, error instanceof Error ? error.message : "无法读取上下文目录。", true);
    }
  }

  #renderDirectory(editId?: string) {
    this.#directory.replaceChildren(...groups.map(group => {
      const section = document.createElement("section"); section.className = "settings-card context-catalog-group";
      const heading = document.createElement("h3"); heading.textContent = group.label; section.append(heading);
      const items = this.#directoryItems.filter(item => item.kind === group.kind).sort(compareItems);
      for (const item of items) {
        const row = document.createElement("div"); row.className = "context-catalog-item";
        if (editId === item.id) row.append(this.#itemEditor(item));
        else {
          const title = document.createElement("strong"); title.textContent = item.displayName;
          const rank = document.createElement("small");
          rank.textContent = item.fixedPosition ? fixedPositionLabel : `排序 ${item.sortOrder}`;
          const edit = document.createElement("button");
          edit.type = "button"; edit.className = "settings-secondary"; edit.textContent = "编辑";
          edit.setAttribute("aria-label", `编辑${item.displayName}`);
          edit.addEventListener("click", () => {
            if (this.#savingItem) return;
            feedback(this.#directoryFeedback);
            this.#renderDirectory(item.id);
            this.#directory.querySelector("input")?.focus();
          });
          row.append(title, rank, edit);
        }
        section.append(row);
      }
      if (!items.length) {
        const empty = document.createElement("p"); empty.textContent = group.empty; section.append(empty);
      }
      return section;
    }));
  }

  #itemEditor(item: ContextCatalogItem) {
    const form = document.createElement("form"); form.className = "context-item-editor";
    const fieldset = document.createElement("fieldset");
    const name = document.createElement("input");
    name.value = item.displayName; name.required = true; name.maxLength = 80;
    const nameLabel = document.createElement("label"); nameLabel.append("显示名称", name);
    fieldset.append(nameLabel);
    const order = item.fixedPosition ? undefined : document.createElement("input");
    if (order) {
      order.type = "number"; order.step = "1"; order.required = true; order.value = String(item.sortOrder);
      const orderLabel = document.createElement("label"); orderLabel.append("排序", order);
      fieldset.append(orderLabel);
    }
    const actions = document.createElement("div"); actions.className = "context-item-actions";
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "settings-secondary"; cancel.textContent = "取消";
    cancel.addEventListener("click", () => { this.#renderDirectory(); feedback(this.#directoryFeedback); });
    const save = document.createElement("button"); save.type = "submit"; save.className = "settings-primary"; save.textContent = "保存";
    actions.append(cancel, save);
    fieldset.append(actions); form.append(fieldset);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const parsed = ContextCatalogEditSchema.safeParse({ displayName: name.value, ...(order && { sortOrder: order.valueAsNumber }) });
      if (!parsed.success) {
        feedback(this.#directoryFeedback, order ? "请输入显示名称和有效的整数排序。" : "请输入显示名称。", true);
        return;
      }
      void this.#saveItem(item, parsed.data, fieldset);
    });
    return form;
  }

  async #saveItem(item: ContextCatalogItem, input: ContextCatalogEdit, form: HTMLFieldSetElement) {
    if (this.#savingItem) return;
    const generation = this.#directoryGeneration;
    this.#savingItem = true; form.disabled = true; this.#onBusyChanged();
    feedback(this.#directoryFeedback, "正在保存目录…");
    try {
      const result = await this.#bridge.saveContextCatalogItem(item.id, input);
      if (generation !== this.#directoryGeneration) return;
      const updated = unwrap(result);
      this.#directoryItems = this.#directoryItems.map(current => current.id === updated.id ? updated : current);
      if (this.#profile) {
        const selection = this.#selectedItems();
        this.#profileItems = this.#profileItems.map(current => current.id === updated.id ? updated : current);
        this.#renderChoices(selection);
      } else if (!this.#panel.hidden) void this.#loadProfile();
      this.#renderDirectory();
      feedback(this.#directoryFeedback, "已保存。");
    } catch (error) {
      if (generation === this.#directoryGeneration) feedback(this.#directoryFeedback, error instanceof Error ? error.message : "无法保存目录。", true);
    } finally {
      if (generation === this.#directoryGeneration) {
        this.#savingItem = false; form.disabled = false; this.#onBusyChanged();
      }
    }
  }
}
