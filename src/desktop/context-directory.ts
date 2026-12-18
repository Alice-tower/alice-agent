import { ContextDirectorySort, rowId } from "./context-directory-sort.ts";
import { SystemPromptDialog } from "./system-prompt-dialog.ts";
import { ContextCatalogEditSchema } from "../api/contracts.ts";
import type { ContextCatalogItem } from "../api/contracts.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";

const ruleGroups = [
  { kind: "system-prompt", label: "系统提示词", empty: "暂无提示词" },
  { kind: "conversation-history", label: "会话历史", empty: "暂无规则" },
  { kind: "user-prefix", label: "用户消息前置", empty: "暂无前置项" },
] as const;
const toolGroup = { kind: "tool", label: "可用工具", empty: "暂无工具" } as const;
export const contextGroups = [...ruleGroups, toolGroup] as const;

type ContextGroup = typeof contextGroups[number];

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

function unwrap<T>(result: BridgeResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export class ContextDirectory {
  readonly #prompt = new SystemPromptDialog();
  readonly #root = element<HTMLFieldSetElement>("context-catalog");
  readonly #feedback = element<HTMLElement>("context-catalog-feedback");
  readonly #sorting: ContextDirectorySort;
  readonly #tabs = [element<HTMLButtonElement>("context-rules-tab"), element<HTMLButtonElement>("context-tools-tab")];
  readonly #rules = element<HTMLElement>("context-rules-panel");
  readonly #tools = element<HTMLElement>("context-tools-panel");
  readonly #bridge: DesktopBridge;
  readonly #onBusyChanged: () => void;
  readonly #onChanged: (items: ContextCatalogItem[]) => void;
  #items: ContextCatalogItem[] = [];
  #generation = 0;
  #editingId: string | undefined;

  constructor(
    bridge: DesktopBridge,
    onBusyChanged: () => void,
    onChanged: (items: ContextCatalogItem[]) => void,
  ) {
    this.#bridge = bridge;
    this.#onBusyChanged = onBusyChanged;
    this.#onChanged = onChanged;
    for (const [index, tab] of this.#tabs.entries()) {
      tab.addEventListener("click", () => this.#selectTab(index));
      tab.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
        this.#selectTab(next);
        this.#tabs[next]?.focus();
      });
    }
    this.#sorting = new ContextDirectorySort(this.#root, (item, ids) => {
      void this.#save(async () => unwrap(await this.#bridge.saveContextCatalogOrder(item.kind, ids)),
        rowId(item.id), ".context-sort-handle", "已保存顺序。");
    });
  }

  get busy() { return this.#root.disabled; }

  discard() {
    this.#generation++;
    this.#prompt.close();
    this.#sorting.clear();
    this.#editingId = undefined;
    this.#items = [];
    this.#rules.replaceChildren();
    this.#tools.replaceChildren();
    if (this.busy) this.#setSaving(false);
    this.#selectTab(0);
    this.#setFeedback();
  }

  async load() {
    if (this.busy) return;
    this.discard();
    const generation = this.#generation;
    this.#setFeedback("正在读取上下文目录…");
    try {
      const result = await this.#bridge.contextCatalog();
      if (generation !== this.#generation) return;
      this.#items = unwrap(result);
      this.#render();
      this.#setFeedback();
    } catch (error) {
      if (generation === this.#generation) this.#setFeedback(error instanceof Error ? error.message : "无法读取上下文目录。", true);
    }
  }

  #selectTab(index: number) {
    if (this.busy || this.#tabs[index]?.getAttribute("aria-selected") === "true") return;
    this.#sorting.clear();
    if (this.#editingId) {
      this.#render();
      this.#setFeedback();
    }
    for (const [tabIndex, tab] of this.#tabs.entries()) {
      const selected = tabIndex === index;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    this.#rules.hidden = index !== 0;
    this.#tools.hidden = index !== 1;
  }

  #setFeedback(message = "", failed = false) {
    this.#feedback.textContent = message;
    this.#feedback.hidden = !message;
    this.#feedback.dataset.error = String(failed);
  }

  #setSaving(saving: boolean) {
    this.#root.disabled = saving;
    this.#prompt.setSaving(saving);
    this.#root.setAttribute("aria-busy", String(saving));
    this.#onBusyChanged();
  }

  #render(editingId?: string) {
    this.#editingId = editingId;
    this.#rules.replaceChildren(...ruleGroups.map(group => this.#group(group)));
    this.#tools.replaceChildren(this.#group(toolGroup));
  }

  #group(group: ContextGroup) {
    const section = document.createElement("section");
    section.className = "context-catalog-group";
    section.setAttribute("aria-label", group.label);
    if (group.kind !== "tool") {
      const title = document.createElement("h3");
      title.textContent = group.label;
      if (group.kind === "system-prompt") {
        const heading = document.createElement("div");
        heading.className = "context-prompt-heading";
        const add = document.createElement("button");
        add.type = "button";
        add.className = "context-catalog-edit";
        add.id = "add-system-prompt";
        add.textContent = "＋ 新增";
        add.setAttribute("aria-label", "新增系统提示词");
        add.addEventListener("click", () => this.#editPrompt());
        heading.append(title, add);
        section.append(heading);
      } else section.append(title);
    }
    const items = this.#items.filter(item => item.kind === group.kind);
    for (const item of items) section.append(this.#row(item, items));
    if (!items.length) {
      const empty = document.createElement("p");
      empty.textContent = group.empty;
      section.append(empty);
    }
    return section;
  }

  #row(item: ContextCatalogItem, items: ContextCatalogItem[]) {
    const row = document.createElement("div");
    row.id = rowId(item.id);
    row.className = "context-catalog-item";
    if (this.#editingId === item.id) {
      row.append(this.#editor(item, row));
      return row;
    }

    const name = document.createElement("strong");
    name.textContent = item.displayName;
    const rank = document.createElement("span");
    rank.className = "context-sort-value";
    rank.textContent = item.kind === "conversation-history" ? "固定" : String(item.sortOrder);
    rank.setAttribute("aria-label", item.kind === "conversation-history" ? "位置固定" : `排序 ${item.sortOrder}`);

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "context-catalog-edit";
    edit.textContent = "编辑";
    edit.setAttribute("aria-label", `编辑${item.displayName}`);
    edit.addEventListener("click", () => {
      if (item.kind === "system-prompt") return this.#editPrompt(item);
      this.#sorting.clear();
      this.#setFeedback();
      this.#render(item.id);
      element<HTMLElement>(row.id).querySelector("input")?.focus();
    });
    row.append(name, rank, edit);
    if (item.kind === "system-prompt") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "context-catalog-edit context-prompt-delete";
      remove.textContent = "删除";
      remove.setAttribute("aria-label", `删除${item.displayName}`);
      remove.addEventListener("click", () => {
        this.#sorting.clear();
        this.#prompt.confirmDelete(item.displayName, () => {
          void this.#save(async () => {
            unwrap(await this.#bridge.deleteSystemPrompt(item.id));
            return this.#items.filter(current => current.id !== item.id);
          }, this.#rules.id, "#add-system-prompt", "已删除提示词。");
        });
      });
      row.append(remove);
    }
    if (item.kind !== "conversation-history") row.append(this.#sorting.handle(item, items, this.#editingId !== undefined));
    return row;
  }

  #editPrompt(item?: Extract<ContextCatalogItem, { kind: "system-prompt" }>) {
    this.#sorting.clear();
    this.#setFeedback();
    this.#prompt.edit(item, input => {
      void this.#save(async () => {
        if (!item) return [...this.#items, unwrap(await this.#bridge.createSystemPrompt(input))];
        const updated = unwrap(await this.#bridge.saveContextCatalogItem(item.id, input));
        return this.#items.map(current => current.id === item.id ? updated : current);
      }, item ? rowId(item.id) : this.#rules.id, item ? ".context-catalog-edit" : "#add-system-prompt", "已保存提示词。");
    });
  }

  #editor(item: ContextCatalogItem, row: HTMLElement) {
    const form = document.createElement("form");
    form.className = "context-item-editor";
    const name = document.createElement("input");
    name.value = item.displayName;
    name.required = true;
    name.maxLength = 80;
    const nameLabel = document.createElement("label");
    nameLabel.append("显示名称", name);
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "context-catalog-edit";
    cancel.textContent = "取消";
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "settings-primary";
    save.textContent = "保存";
    form.append(nameLabel, cancel, save);

    const discardEdit = () => {
      this.#setFeedback();
      this.#render();
      this.#focus(row.id, ".context-catalog-edit");
    };
    cancel.addEventListener("click", discardEdit);
    form.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing || this.busy) return;
      event.preventDefault();
      discardEdit();
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const edit = ContextCatalogEditSchema.safeParse({ displayName: name.value });
      if (!edit.success) {
        this.#setFeedback("请输入显示名称。", true);
        return;
      }
      void this.#save(async () => {
        const updated = unwrap(await this.#bridge.saveContextCatalogItem(item.id, edit.data));
        return this.#items.map(current => current.id === updated.id ? updated : current);
      }, row.id, ".context-catalog-edit", "已保存名称。");
    });
    return form;
  }

  #focus(id: string, selector: string) { document.getElementById(id)?.querySelector<HTMLElement>(selector)?.focus(); }

  async #save(request: () => Promise<ContextCatalogItem[]>, id: string, selector: string, message: string) {
    if (this.busy) return;
    const generation = this.#generation;
    this.#setSaving(true);
    this.#setFeedback("正在保存目录…");
    try {
      const items = await request();
      if (generation !== this.#generation) return;
      if (this.#prompt.open) this.#prompt.close();
      this.#items = items;
      this.#onChanged(items);
      this.#render();
      this.#setFeedback(message);
    } catch (error) {
      if (generation !== this.#generation) return;
      const message = error instanceof Error ? error.message : "无法保存上下文目录。";
      this.#setFeedback(message, true);
      if (this.#prompt.open) this.#prompt.error(message);
    } finally {
      if (generation === this.#generation) {
        this.#setSaving(false);
        if (!this.#prompt.open) this.#focus(id, this.#editingId ? "input" : selector);
      }
    }
  }
}
