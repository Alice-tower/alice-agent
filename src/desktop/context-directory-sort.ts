import type { ContextCatalogItem } from "../api/contracts.ts";

type SortState = {
  item: ContextCatalogItem;
  ids: string[];
  rows: HTMLElement[];
  handle: HTMLButtonElement;
  from: number;
  to: number;
  mode: "pointer" | "keyboard";
};

export function rowId(itemId: string) { return `context-catalog-row-${itemId}`; }

export class ContextDirectorySort {
  readonly #root: HTMLFieldSetElement;
  readonly #sortStatus: HTMLElement;
  readonly #save: (item: ContextCatalogItem, ids: string[]) => void;
  #sort: SortState | undefined;

  constructor(root: HTMLFieldSetElement, save: (item: ContextCatalogItem, ids: string[]) => void) {
    this.#root = root;
    this.#save = save;
    const status = root.querySelector<HTMLElement>("#context-sort-status");
    if (!status) throw new Error("Missing catalog sort status.");
    this.#sortStatus = status;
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

  handle(item: ContextCatalogItem, items: ContextCatalogItem[], editing: boolean) {
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "context-sort-handle";
    handle.disabled = items.length < 2 || editing;
    handle.draggable = !handle.disabled;
    handle.title = items.length < 2 ? "组内只有一项" : "拖动排序";
    handle.setAttribute("aria-label", `调整${item.displayName}的顺序`);
    handle.setAttribute("aria-pressed", "false");
    const grip = document.createElement("span");
    grip.className = "context-sort-grip";
    grip.setAttribute("aria-hidden", "true");
    handle.append(grip);

    handle.addEventListener("dragstart", event => {
      if (!event.dataTransfer || this.#root.disabled || handle.disabled) { event.preventDefault(); return; }
      this.#startSort(item, items, handle, "pointer");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });
    handle.addEventListener("dragend", () => { if (this.#sort?.handle === handle) this.clear(); });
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
        this.clear();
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
      if (this.#sort?.mode === "keyboard" && this.#sort.handle === handle) this.clear();
    });
    return handle;
  }

  #startSort(item: ContextCatalogItem, items: ContextCatalogItem[], handle: HTMLButtonElement, mode: SortState["mode"]) {
    this.clear();
    const ids = items.map(current => current.id);
    const from = ids.indexOf(item.id);
    const rows = ids.map(id => {
      const row = document.getElementById(rowId(id));
      if (!row) throw new Error(`Missing catalog row: ${id}`);
      return row;
    });
    this.#sort = { item, ids, rows, handle, from, to: from, mode };
    this.#root.dataset.sorting = mode;
    handle.closest<HTMLElement>(".context-catalog-item")?.setAttribute("data-sort-source", "true");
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

  clear() {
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
    this.clear();
    if (to === sort.from) return;
    const ids = sort.ids.filter(id => id !== sort.item.id);
    ids.splice(to, 0, sort.item.id);
    this.#save(sort.item, ids);
  }
}
