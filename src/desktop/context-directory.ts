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
type SortState = {
  item: ContextCatalogItem;
  ids: string[];
  rows: HTMLElement[];
  handle: HTMLButtonElement;
  from: number;
  to: number;
  mode: "pointer" | "keyboard";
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

function rowId(itemId: string) { return `context-catalog-row-${itemId}`; }

export class ContextDirectory {
  readonly #root = element<HTMLFieldSetElement>("context-catalog");
  readonly #feedback = element<HTMLElement>("context-catalog-feedback");
  readonly #sortStatus = element<HTMLElement>("context-sort-status");
  readonly #tabs = [element<HTMLButtonElement>("context-rules-tab"), element<HTMLButtonElement>("context-tools-tab")];
  readonly #rules = element<HTMLElement>("context-rules-panel");
  readonly #tools = element<HTMLElement>("context-tools-panel");
  readonly #bridge: DesktopBridge;
  readonly #onBusyChanged: () => void;
  readonly #onChanged: (items: ContextCatalogItem[]) => void;
  #items: ContextCatalogItem[] = [];
  #generation = 0;
  #editingId: string | undefined;
  #sort: SortState | undefined;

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
    this.#root.addEventListener("dragover", event => {
      const sort = this.#sort;
      if (sort?.mode !== "pointer") return;
      const index = this.#pointerTarget(event, sort);
      this.#previewPosition(sort, index ?? sort.from);
      if (index === undefined) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    });
    this.#root.addEventListener("drop", event => {
      const sort = this.#sort;
      if (sort?.mode !== "pointer") return;
      const index = this.#pointerTarget(event, sort);
      if (index === undefined) return;
      event.preventDefault();
      this.#commitSort(sort, index);
    });
  }

  get busy() { return this.#root.disabled; }

  discard() {
    this.#generation++;
    this.#clearSort();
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
    this.#clearSort();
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
      section.append(title);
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
    rank.textContent = String(item.sortOrder);
    rank.setAttribute("aria-label", `排序 ${item.sortOrder}`);

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "context-catalog-edit";
    edit.textContent = "编辑";
    edit.setAttribute("aria-label", `编辑${item.displayName}`);
    edit.addEventListener("click", () => {
      this.#clearSort();
      this.#setFeedback();
      this.#render(item.id);
      element<HTMLElement>(row.id).querySelector("input")?.focus();
    });
    row.append(name, rank, edit, this.#sortHandle(item, items));
    return row;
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

  #sortHandle(item: ContextCatalogItem, items: ContextCatalogItem[]) {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "context-sort-handle";
    handle.disabled = items.length < 2 || this.#editingId !== undefined;
    handle.draggable = !handle.disabled;
    handle.title = items.length < 2 ? "组内只有一项" : "拖动排序";
    handle.setAttribute("aria-label", `调整${item.displayName}的顺序`);
    handle.setAttribute("aria-pressed", "false");
    const grip = document.createElement("span");
    grip.className = "context-sort-grip";
    grip.setAttribute("aria-hidden", "true");
    handle.append(grip);

    handle.addEventListener("dragstart", event => {
      if (!event.dataTransfer || this.busy || handle.disabled) { event.preventDefault(); return; }
      this.#startSort(item, items, handle, "pointer");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });
    handle.addEventListener("dragend", () => { if (this.#sort?.handle === handle) this.#clearSort(); });
    handle.addEventListener("click", () => {
      const sort = this.#sort;
      if (sort?.handle === handle && sort.mode === "keyboard") this.#commitSort(sort, sort.to);
      else this.#startSort(item, items, handle, "keyboard");
    });
    handle.addEventListener("keydown", event => {
      const sort = this.#sort;
      if (sort?.mode !== "keyboard" || sort.handle !== handle) return;
      if (event.key === "Tab" || event.key === "Escape") {
        if (event.key === "Escape") event.preventDefault();
        this.#clearSort();
        return;
      }
      const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
      if (!step) return;
      event.preventDefault();
      const index = Math.max(0, Math.min(sort.to + step, sort.ids.length - 1));
      this.#previewPosition(sort, index);
      this.#sortStatus.textContent = `第 ${index + 1} 项，共 ${sort.ids.length} 项。`;
    });
    handle.addEventListener("blur", () => {
      if (this.#sort?.mode === "keyboard" && this.#sort.handle === handle) this.#clearSort();
    });
    return handle;
  }

  #startSort(item: ContextCatalogItem, items: ContextCatalogItem[], handle: HTMLButtonElement, mode: SortState["mode"]) {
    this.#clearSort();
    const ids = items.map(current => current.id);
    const from = ids.indexOf(item.id);
    const rows = ids.map(id => element<HTMLElement>(rowId(id)));
    this.#sort = { item, ids, rows, handle, from, to: from, mode };
    this.#root.dataset.sorting = mode;
    element<HTMLElement>(rowId(item.id)).dataset.sortSource = "true";
    handle.setAttribute("aria-pressed", "true");
    if (mode === "keyboard") this.#sortStatus.textContent = "用上下方向键调整顺序，按空格或回车保存，按 Esc 取消。";
  }

  #pointerTarget(event: DragEvent, sort: SortState): number | undefined {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(".context-catalog-item") : null;
    if (!row) return undefined;
    const index = sort.rows.indexOf(row);
    if (index < 0) return undefined;
    const bounds = row.getBoundingClientRect();
    const position = index + Number(event.clientY > bounds.top + bounds.height / 2);
    return position > sort.from ? position - 1 : position;
  }

  #previewPosition(sort: SortState, to: number) {
    delete sort.rows[sort.to]?.dataset.sortDrop;
    sort.to = to;
    const target = sort.rows[to];
    if (target && to !== sort.from) target.dataset.sortDrop = to < sort.from ? "before" : "after";
  }

  #clearSort() {
    const sort = this.#sort;
    if (!sort) return;
    this.#sort = undefined;
    delete sort.rows[sort.to]?.dataset.sortDrop;
    delete sort.rows[sort.from]?.dataset.sortSource;
    delete this.#root.dataset.sorting;
    sort.handle.setAttribute("aria-pressed", "false");
    this.#sortStatus.textContent = "";
  }

  #commitSort(sort: SortState, to: number) {
    this.#clearSort();
    if (to === sort.from) return;
    const ids = sort.ids.filter(id => id !== sort.item.id);
    ids.splice(to, 0, sort.item.id);
    void this.#save(async () => unwrap(await this.#bridge.saveContextCatalogOrder(sort.item.kind, ids)),
      rowId(sort.item.id), ".context-sort-handle", "已保存顺序。");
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
      this.#items = items;
      this.#onChanged(items);
      this.#render();
      this.#setFeedback(message);
    } catch (error) {
      if (generation === this.#generation) this.#setFeedback(error instanceof Error ? error.message : "无法保存上下文目录。", true);
    } finally {
      if (generation === this.#generation) {
        this.#setSaving(false);
        this.#focus(id, this.#editingId ? "input" : selector);
      }
    }
  }
}
