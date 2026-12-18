import type { DesktopBridge } from "./bridge.ts";
import { button, copyButton, textElement } from "./request-ui.ts";

export interface JsonReading {
  query: string;
  index: number;
  wrap: boolean;
}

// Keep the original token spelling (notably large numbers) and never interpret strings as markup.
function jsonTree(source: string, tree: HTMLElement): HTMLElement[] {
  try { JSON.parse(source); }
  catch {
    const raw = textElement("div", source);
    tree.append(raw);
    return [raw];
  }

  const rows: HTMLElement[] = [];
  let parent = tree;
  let row: HTMLElement | undefined;
  const tokens = source.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    if (token === ",") {
      row?.append(",");
      row = undefined;
      continue;
    }
    if (token === ":") {
      row?.append(": ");
      continue;
    }
    const closing = token === "}" || token === "]";
    const opening = token === "{" || token === "[";
    if (closing) {
      parent = parent.parentElement ?? tree;
      row = undefined;
    }
    if (!row) {
      row = document.createElement("div");
      rows.push(row);
      parent.append(row);
    }
    if (opening && (next === "}" || next === "]")) {
      row.append(token, next);
      index++;
    } else if (opening) {
      const branch = document.createElement("details");
      branch.open = true;
      const head = document.createElement("summary");
      head.append(...row.childNodes, token);
      branch.append(head);
      row.replaceWith(branch);
      rows[rows.length - 1] = head;
      parent = branch;
      row = undefined;
    } else if (closing) {
      row.append(token);
    } else {
      const value = textElement("span", token);
      value.className = next === ":" ? "json-key" : token.startsWith('"') ? "json-string" : "json-literal";
      if (/\[image omitted, sha256=[a-f0-9]{64}\]/.test(token)) {
        value.classList.add("omitted-image");
        value.title = "记录中已省略图片数据，实际请求包含完整图片";
      }
      row.append(value);
    }
  }
  return rows;
}

function matchRange(row: HTMLElement, start: number, length: number) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const range = new Range();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = offset + (node.textContent?.length ?? 0);
    if (offset <= start && start < end) range.setStart(node, start - offset);
    if (start + length <= end) {
      range.setEnd(node, start + length - offset);
      return range;
    }
    offset = end;
  }
}

function jsonSearch(rows: HTMLElement[], tree: HTMLElement, state: JsonReading) {
  const search = document.createElement("div");
  search.className = "request-search";
  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "搜索 JSON";
  input.setAttribute("aria-label", input.placeholder);
  input.value = state.query;
  const result = document.createElement("span");
  result.setAttribute("role", "status");
  const prev = button("↑", () => move(-1));
  const next = button("↓", () => move(1));
  prev.setAttribute("aria-label", "上一个匹配");
  next.setAttribute("aria-label", "下一个匹配");
  search.append(input, result, prev, next);

  const hits: { row: HTMLElement; start: number }[] = [];
  function move(delta: number, reveal = true) {
    CSS.highlights.delete("request-match");
    prev.disabled = next.disabled = !hits.length;
    if (!hits.length) {
      result.textContent = state.query ? "0/0" : "";
      return;
    }
    state.index = (state.index + delta + hits.length) % hits.length;
    const hit = hits[state.index]!;
    result.textContent = `${state.index + 1}/${hits.length}`;
    const range = matchRange(hit.row, hit.start, state.query.length);
    if (!range) return;
    CSS.highlights.set("request-match", new Highlight(range));
    if (!reveal) return;
    for (let el = hit.row.parentElement; el && el !== tree; el = el.parentElement) {
      if (el instanceof HTMLDetailsElement) el.open = true;
    }
    const box = range.getBoundingClientRect();
    const viewport = tree.getBoundingClientRect();
    tree.scrollTop += box.top - viewport.top - viewport.height / 2;
    tree.scrollLeft += box.left - viewport.left - viewport.width / 2;
  }
  let pending: number | undefined;
  function find(reveal: boolean, delta = 0) {
    window.clearTimeout(pending);
    pending = undefined;
    hits.length = 0;
    if (state.query) {
      const pattern = new RegExp(state.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      for (const row of rows) {
        for (const match of (row.textContent ?? "").matchAll(pattern)) hits.push({ row, start: match.index });
      }
    }
    move(delta, reveal);
  }
  input.addEventListener("input", () => {
    state.query = input.value;
    state.index = 0;
    window.clearTimeout(pending);
    CSS.highlights.delete("request-match");
    result.textContent = "";
    prev.disabled = next.disabled = true;
    pending = state.query ? window.setTimeout(() => {
      if (tree.isConnected) find(true);
    }, 300) : undefined;
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (pending !== undefined) find(true, event.shiftKey ? -1 : 0);
      else if (state.query) move(event.shiftKey ? -1 : 1);
    }
  });
  find(false);
  return search;
}

export type JsonView = "request" | "assembly";

export function jsonView(
  bridge: DesktopBridge, pane: HTMLElement, source: string, view: JsonView, state: JsonReading,
  select: (view: JsonView) => void,
) {
  const tree = document.createElement("div");
  tree.className = "request-json";
  const rows = jsonTree(source, tree);
  const toolbar = document.createElement("div");
  toolbar.className = "request-toolbar request-json-toolbar";
  const choices = document.createElement("div");
  choices.className = "request-json-choices";
  for (const [key, label] of [["request", "请求体"], ["assembly", "组装快照"]] as const) {
    const tab = button(label, () => { if (view !== key) select(key); });
    tab.setAttribute("aria-pressed", String(view === key));
    choices.append(tab);
  }
  const wrap = document.createElement("label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = state.wrap;
  tree.classList.toggle("wrap", state.wrap);
  checkbox.addEventListener("change", () => {
    state.wrap = checkbox.checked;
    tree.classList.toggle("wrap", state.wrap);
  });
  wrap.append(checkbox, "自动换行");
  const copy = copyButton(bridge, view === "request" ? "复制请求 JSON" : "复制组装快照", source);
  toolbar.append(choices, jsonSearch(rows, tree, state), wrap, copy);
  if (tree.querySelector(".omitted-image")) toolbar.append(textElement("span", "高亮字段已省略图片数据，保留 SHA-256 摘要"));
  pane.append(toolbar);
  return tree;
}
