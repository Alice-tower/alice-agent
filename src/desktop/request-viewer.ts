import type { ModelRequestGroup, ModelRequestScope } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { navigateDetailTabs, selectDetailTab } from "./detail-tabs.ts";
import { jsonView, type JsonReading, type JsonView } from "./request-json.ts";
import { addedFrom, requestMessages, requestPayload } from "./request-messages.ts";
import { button, dateTime, element, textElement } from "./request-ui.ts";
import type { LoadedRequest } from "./request-assembly.ts";
import { assemblyView } from "./request-assembly-view.ts";
import { messagesView, overview } from "./request-views.ts";
import { renderRequestStatus } from "./token-usage.ts";

const sections = [["messages", "消息内容"], ["rules", "组装详情"], ["json", "原始 JSON"]] as const;
type Section = typeof sections[number][0];
type Round = ModelRequestGroup["requests"][number];
interface Reading {
  top: number;
  left: number;
  expanded: boolean[];
  json: JsonReading;
}

export class RequestViewer {
  readonly #bridge: DesktopBridge;
  readonly #dialog = element<HTMLDialogElement>("request-record-dialog");
  readonly #maximize = element<HTMLButtonElement>("request-maximize");
  readonly #rounds = element("request-rounds");
  readonly #parameters = element("request-parameters");
  readonly #status = element("request-status");
  readonly #facts = element("request-facts");
  readonly #nav = element("request-record-sections");
  readonly #pane = element("request-record-pane");
  readonly #tabs = new Map<Section, HTMLButtonElement>();
  readonly #reading = new Map<string, Reading>();
  #active: { scroll: HTMLElement; state: Reading; updateUsage?: (request: Round, previous?: Round) => void } | undefined;
  #generation = 0;
  #selected: { request: Round; previous?: Round } | undefined;
  #loaded: LoadedRequest | undefined;
  #section: Section = "messages";
  #json: JsonView = "request";
  #onlyAdded = false;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#dialog.addEventListener("close", () => { if (!this.#dialog.open) this.#clear(); });
    this.#maximize.addEventListener("click", () => {
      const full = this.#dialog.classList.toggle("maximized");
      this.#maximize.title = full ? "还原" : "最大化";
      this.#maximize.setAttribute("aria-label", this.#maximize.title);
      this.#maximize.querySelector("path")?.setAttribute("d", full
        ? "M8 3v5H3m14 0h-5V3m0 14v-5h5M3 12h5v5"
        : "M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5");
    });
    this.#parameters.addEventListener("click", () => {
      this.#facts.hidden = !this.#facts.hidden;
      this.#parameters.setAttribute("aria-expanded", String(!this.#facts.hidden));
    });
    this.#dialog.addEventListener("keydown", event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && this.#section === "json") {
        event.preventDefault();
        const search = this.#pane.querySelector<HTMLInputElement>('input[type="search"]');
        search?.focus();
        search?.select();
      }
    });
    this.#nav.addEventListener("keydown", navigateDetailTabs);
    for (const [key, label] of sections) {
      const tab = button(label, () => { if (this.#section !== key) this.#select(key); });
      tab.id = `request-record-tab-${key}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", this.#pane.id);
      this.#tabs.set(key, tab);
      this.#nav.append(tab);
    }
    this.#select("messages");
  }

  reset() {
    this.#dialog.close();
    this.#clear();
    this.#reading.clear();
    this.#onlyAdded = false;
    this.#json = "request";
    this.#select("messages");
  }

  #clear() {
    this.#generation++;
    this.#remember();
    this.#loaded = undefined;
    this.#selected = undefined;
    this.#status.textContent = "";
    this.#rounds.replaceChildren();
    this.#pane.replaceChildren();
    this.#facts.replaceChildren();
    this.#facts.hidden = true;
    this.#parameters.setAttribute("aria-expanded", "false");
    const preview = element("request-input-preview");
    preview.textContent = preview.title = "";
    const model = element("request-model");
    model.textContent = model.title = "";
    const time = element("request-time");
    time.textContent = "";
    time.removeAttribute("datetime");
    element("request-round-title").textContent = "请求轮次";
  }

  // A request can finish while its payload is open. Keep the current tab and reading position.
  refreshUsage(groups: ModelRequestGroup[]) {
    const selected = this.#selected?.request;
    if (selected?.status !== "running" || !this.#dialog.open) return;
    const requests = groups.find(group => group.runId === selected.runId)?.requests;
    if (!requests) return;
    const index = requests.findIndex(request => request.id === selected.id);
    const request = requests[index];
    if (request) this.#showUsage(request, requests[index - 1]);
  }

  #showUsage(request: Round, previous?: Round) {
    this.#selected = { request, previous };
    renderRequestStatus(this.#status, request);
    this.#active?.updateUsage?.(request, previous);
  }

  open(scope: ModelRequestScope, group: ModelRequestGroup, index: number) {
    const preview = element("request-input-preview");
    preview.textContent = preview.title = group.inputPreview;
    element("request-round-title").textContent = `请求轮次 · ${group.requests.length}`;
    const rounds = group.requests.map((request, i) => {
      const item = button(`第 ${request.turn} 轮`, () => {
        if (!item.hasAttribute("aria-current") || !this.#loaded) void this.#load(scope, group, i);
      });
      item.append(textElement("small", new Date(request.createdAt).toLocaleTimeString("zh-CN", { hour12: false })));
      return item;
    });
    this.#rounds.replaceChildren(...rounds);
    this.#dialog.showModal();
    void this.#load(scope, group, index);
  }

  async #read(scope: ModelRequestScope, request: Round) {
    const result = await this.#bridge.requestRecord(scope, request.id);
    if (!result.ok) throw new Error(result.error);
    if (result.value.id !== request.id || result.value.runId !== request.runId || result.value.turn !== request.turn) {
      throw new Error("请求记录与所选轮次不一致。");
    }
    return result.value;
  }

  async #load(scope: ModelRequestScope, group: ModelRequestGroup, index: number) {
    const request = group.requests[index];
    if (!request) return;
    const generation = ++this.#generation;
    this.#remember();
    this.#loaded = undefined;
    this.#parameters.toggleAttribute("disabled", true);
    this.#facts.replaceChildren();
    this.#pane.replaceChildren(textElement("p", "正在读取请求…"));
    const model = element("request-model");
    model.textContent = model.title = request.model;
    const time = element<HTMLTimeElement>("request-time");
    time.textContent = dateTime(request.createdAt);
    time.dateTime = new Date(request.createdAt).toJSON();
    for (const [i, item] of Array.from(this.#rounds.children).entries()) {
      if (i === index) {
        item.setAttribute("aria-current", "true");
        item.scrollIntoView({ block: "nearest" });
      } else item.removeAttribute("aria-current");
    }

    const prior = group.requests[index - 1];
    const adjacent = prior && prior.runId === request.runId && prior.turn === request.turn - 1;
    this.#showUsage(request, prior);
    const [current, previous] = await Promise.allSettled([
      this.#read(scope, request), adjacent ? this.#read(scope, prior) : undefined,
    ]);
    if (generation !== this.#generation || !this.#dialog.open) return;
    if (current.status === "rejected") {
      const error = current.reason;
      const retry = button("重试", () => void this.#load(scope, group, index));
      this.#pane.replaceChildren(textElement("p", error instanceof Error ? error.message : "读取请求失败。"), retry);
      return;
    }
    const detail = current.value;
    if (this.#selected?.request.status === "running") this.#showUsage(detail, previous.status === "fulfilled" ? previous.value : prior);
    const { messages, declarations } = requestPayload(detail.request.body) ?? {};
    const loaded: LoadedRequest = { detail, inputCreatedAt: group.inputCreatedAt, messages, declarations, note: "" };
    if (request.turn > 1 && messages) {
      const before = previous.status === "fulfilled" && previous.value ? requestMessages(previous.value.request.body) : undefined;
      loaded.start = addedFrom(messages, before);
      if (loaded.start === undefined) loaded.note = before
        ? "本轮调整了已有消息，无法准确标记新增内容。"
        : "上一轮请求不可用，无法标记新增内容。";
    }
    this.#loaded = loaded;
    this.#facts.append(overview(detail));
    this.#parameters.removeAttribute("disabled");
    this.#render();
  }

  #select(section: Section) {
    this.#section = section;
    selectDetailTab(this.#tabs.values(), this.#tabs.get(section)!, this.#pane);
    this.#render();
  }

  #showMessage(index: number) {
    if (!this.#loaded?.messages?.[index]) return;
    if (this.#loaded.start !== undefined && index < this.#loaded.start) this.#onlyAdded = false;
    this.#select("messages");
    const row = this.#pane.querySelectorAll<HTMLDetailsElement>(".request-message details")[index];
    if (!row) return;
    row.open = true;
    row.querySelector("summary")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: "start" });
  }

  #remember() {
    CSS.highlights.delete("request-match");
    if (!this.#active) return;
    const { scroll, state } = this.#active;
    if (this.#dialog.open) {
      state.top = scroll.scrollTop;
      state.left = scroll.scrollLeft;
    }
    state.expanded = Array.from(scroll.querySelectorAll("details"), item => item.open);
    this.#active = undefined;
  }

  #render() {
    if (!this.#loaded || !this.#selected) return;
    this.#remember();
    this.#pane.replaceChildren();
    const { detail, messages, start, note } = this.#loaded;
    const key = `${detail.id}:${this.#section === "json" ? this.#json : this.#section}`;
    const state: Reading = this.#reading.get(key) ?? {
      top: 0, left: 0, expanded: [], json: { query: "", index: 0, wrap: true },
    };
    this.#reading.set(key, state);
    let scroll: HTMLElement;
    let updateUsage;
    if (this.#section === "messages") {
      scroll = messagesView(this.#bridge, this.#pane, messages, start, note, this.#onlyAdded, value => { this.#onlyAdded = value; });
    } else if (this.#section === "rules") {
      const assembly = assemblyView(this.#loaded, index => this.#showMessage(index));
      scroll = assembly.scroll;
      updateUsage = assembly.updateUsage;
      updateUsage(this.#selected.request, this.#selected.previous);
    } else {
      const source = this.#json === "request" ? detail.request.body : JSON.stringify(detail.assembly, null, 2);
      scroll = jsonView(this.#bridge, this.#pane, source, this.#json, state.json, view => {
        this.#json = view;
        this.#render();
        this.#pane.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
      });
    }
    scroll.classList.add("request-scroll");
    scroll.tabIndex = 0;
    scroll.querySelectorAll("details").forEach((item, index) => { item.open = state.expanded[index] ?? item.open; });
    this.#pane.append(scroll);
    scroll.scrollTo(state.left, state.top);
    scroll.addEventListener("scroll", () => {
      if (this.#active?.scroll !== scroll) return;
      state.top = scroll.scrollTop;
      state.left = scroll.scrollLeft;
    });
    this.#active = { scroll, state, updateUsage };
  }
}
