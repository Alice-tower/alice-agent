import type { ContextAssembly, ModelRequestDetail, ModelRequestGroup, ModelRequestScope } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { navigateDetailTabs, selectDetailTab } from "./detail-tabs.ts";
import { reconcileChildren, reuseChild } from "./dom-reconcile.ts";
import { modelParameterSummary } from "./model-parameters.ts";

const sections = [
  ["overview", "请求总览"], ["assembly", "初始组装"], ["round", "本轮消息与工具"], ["json", "原始 JSON"],
] as const;
type RequestSection = typeof sections[number][0];
type JsonView = "request" | "assembly";
type RequestSelection = { scope: ModelRequestScope; group: ModelRequestGroup; index: number };
type RequestRound = ModelRequestDetail["assembly"]["round"];

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
}

function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function dateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
}

function prettyJson(body: string): string {
  try { return JSON.stringify(JSON.parse(body), null, 2); }
  catch { return body; }
}

function ruleValue(rule: ContextAssembly["rules"][number]): string {
  if (typeof rule.value === "boolean") return rule.value ? "开" : "关";
  if (rule.kind === "user-prefix" && typeof rule.value === "number") {
    return ["关", "临时", "永久", "按间隔临时", "按间隔永久"][rule.value] ?? String(rule.value);
  }
  return String(rule.value);
}

function previewText(content: string): HTMLPreElement {
  const pre = textElement("pre", content);
  pre.className = "detail-text";
  return pre;
}

function section(title: string, content: HTMLElement): HTMLElement {
  const group = document.createElement("section");
  group.className = "request-content-section";
  group.append(textElement("h3", title), content);
  return group;
}

function overview(detail: ModelRequestDetail): HTMLElement {
  const { policy } = detail.assembly;
  const facts = document.createElement("dl");
  facts.className = "request-facts";
  for (const [label, value] of [
    ["请求时间", dateTime(detail.createdAt)],
    ["模型策略", policy.name],
    ["供应商", policy.providerName],
    ["模型", policy.model],
    ["生成参数", modelParameterSummary(policy.parameters)],
    ["请求地址", `${detail.request.method} ${detail.request.url}`],
  ] as const) {
    const row = document.createElement("div");
    row.append(textElement("dt", label), textElement("dd", value));
    facts.append(row);
  }
  return facts;
}

function assemblyView(initial: ContextAssembly): HTMLElement {
  const content = document.createElement("div");
  const table = document.createElement("table");
  table.className = "request-rules-table";
  table.setAttribute("aria-label", "初始组装规则");
  const headings = table.createTHead().insertRow();
  for (const label of ["规则", "当时配置", "结果"]) {
    const heading = textElement("th", label);
    heading.scope = "col";
    headings.append(heading);
  }
  const body = table.createTBody();
  for (const rule of initial.rules) {
    const row = body.insertRow();
    const name = row.insertCell();
    const facts: HTMLElement[] = [];
    if (rule.kind === "user-prefix" && (rule.value === 3 || rule.value === 4) && initial.inputGap) {
      const { elapsedMs, thresholdMs } = initial.inputGap;
      const interval = elapsedMs === undefined ? "首次输入" : `间隔 ${Number((elapsedMs / 60_000).toFixed(2))} 分钟`;
      facts.push(textElement("p", `${interval} · 超过 ${thresholdMs / 60_000} 分钟时注入`));
    }
    for (const prefix of initial.userPrefix.filter(item => item.ruleId === rule.id)) {
      facts.push(textElement("p", prefix.lifetime === "temporary" ? "临时前置" : "永久前置"),
        previewText(JSON.stringify(prefix.data, null, 2)));
    }
    if (facts.length) {
      const details = document.createElement("details");
      details.append(textElement("summary", rule.displayName), ...facts);
      name.append(details);
    } else name.textContent = rule.displayName;
    row.insertCell().textContent = ruleValue(rule);
    const result = row.insertCell();
    result.textContent = rule.applied ? "已加入" : "未加入";
    result.dataset.applied = String(rule.applied);
  }
  const sources = document.createElement("ul");
  for (const source of initial.historyRuns) sources.append(textElement("li", `${source.inputPreview} · ${source.messageCount} 条消息`));
  const historyTitle = `历史来源 · ${initial.historyMessages} 条消息`;
  const history = sources.childElementCount ? document.createElement("details") : textElement("p", historyTitle);
  history.className = "request-history";
  if (sources.childElementCount) history.append(textElement("summary", historyTitle), sources);
  content.append(table, history);
  return content;
}

function roundView(round: RequestRound): HTMLElement {
  const content = document.createElement("div");
  const labels = { system: "系统", user: "用户", assistant: "助手", tool: "工具" } as const;
  const roles = document.createElement("ol");
  roles.className = "request-message-roles";
  for (const role of round.messageRoles) roles.append(textElement("li", labels[role]));
  const tools = document.createElement("ul");
  for (const tool of round.tools) tools.append(textElement("li", tool));
  const results = document.createElement("ul");
  for (const result of round.toolResults) {
    const item = textElement("li", result.name);
    const call = textElement("code", result.toolCallId);
    item.append(" ", call);
    results.append(item);
  }
  content.append(
    section(`消息顺序 · ${round.messageRoles.length} 条`, roles.childElementCount ? roles : textElement("p", "暂无消息。")),
    section("可用工具", tools.childElementCount ? tools : textElement("p", "本轮无可用工具。")),
    section("工具结果", results.childElementCount ? results : textElement("p", "本轮无工具结果。")),
  );
  return content;
}

export class RequestRecords {
  readonly #status = element("request-records-status");
  readonly #refresh = element<HTMLButtonElement>("refresh-request-records");
  readonly #list = element("request-records-list");
  readonly #dialog = element<HTMLDialogElement>("request-record-dialog");
  readonly #title = element("request-record-dialog-title");
  readonly #roundActions = element("request-record-round-actions");
  readonly #previous = element<HTMLButtonElement>("request-record-previous");
  readonly #next = element<HTMLButtonElement>("request-record-next");
  readonly #nav = element("request-record-sections");
  readonly #pane = element("request-record-pane");
  readonly #feedback = element("request-record-feedback");
  readonly #dialogContent = element("request-record-dialog-content");
  readonly #bridge: DesktopBridge;
  readonly #tabs = new Map<RequestSection, HTMLButtonElement>();
  #scope: ModelRequestScope | undefined;
  #selection: RequestSelection | undefined;
  #detail: ModelRequestDetail | undefined;
  #section: RequestSection = "overview";
  #jsonView: JsonView = "request";
  #visible = false;
  #generation = 0;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#refresh.addEventListener("click", () => { void this.refresh(); });
    this.#dialog.addEventListener("close", () => { if (!this.#dialog.open) this.#clearDetail(); });
    this.#previous.addEventListener("click", () => this.#move(-1));
    this.#next.addEventListener("click", () => this.#move(1));
    this.#nav.addEventListener("keydown", navigateDetailTabs);
    for (const [key, label] of sections) {
      const tab = textElement("button", label);
      tab.type = "button";
      tab.id = `request-record-tab-${key}`;
      tab.className = key === "overview" ? "detail-tab detail-tab-primary" : "detail-tab";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", this.#pane.id);
      tab.addEventListener("click", () => { if (this.#section !== key) this.#select(key); });
      this.#tabs.set(key, tab);
      this.#nav.append(tab);
    }
    this.#select("overview");
  }

  setScope(scope: ModelRequestScope | undefined): void {
    if (this.#scope === scope) return;
    this.#scope = scope;
    this.#clear();
    void this.refresh();
  }

  setVisible(visible: boolean): void {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.#clear();
    void this.refresh();
  }

  #clear(): void {
    this.#generation++;
    this.#list.replaceChildren();
    this.#status.textContent = "";
    this.#dialog.close();
    this.#clearDetail();
  }

  async refresh(): Promise<void> {
    if (!this.#visible) return;
    const scope = this.#scope;
    this.#refresh.disabled = true;
    if (!scope) {
      this.#status.textContent = "请先选择对话。";
      return;
    }
    const generation = ++this.#generation;
    this.#status.textContent = "正在读取请求记录…";
    try {
      const result = await this.#bridge.requestRecords(scope);
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      const expanded = new Set(Array.from(this.#list.querySelectorAll<HTMLDetailsElement>("details[open]"), item => item.dataset.renderKey));
      reconcileChildren(this.#list, result.value.map(group => reuseChild(this.#list, group.runId, JSON.stringify(group),
        () => this.#group(scope, group, expanded.has(group.runId)))));
      this.#status.textContent = result.value.length ? "" : "暂无请求记录。";
    } catch (error) {
      if (generation === this.#generation) this.#status.textContent = error instanceof Error ? error.message : "读取请求记录失败。";
    } finally {
      if (generation === this.#generation) this.#refresh.disabled = false;
    }
  }

  #group(scope: ModelRequestScope, group: ModelRequestGroup, expanded: boolean): HTMLDetailsElement {
    const details = document.createElement("details");
    details.className = "request-group";
    details.open = expanded;
    const summary = document.createElement("summary");
    summary.append(textElement("span", group.inputPreview), textElement("small", `${dateTime(group.inputCreatedAt)} · ${group.requests.length} 次请求`));
    details.append(summary);
    const entries = document.createElement("div");
    entries.className = "request-entries";
    for (const [index, request] of group.requests.entries()) {
      const entry = document.createElement("button");
      entry.type = "button";
      entry.className = "request-entry";
      entry.setAttribute("aria-haspopup", "dialog");
      entry.append(textElement("span", `第 ${request.turn} 轮 · ${request.model}`), textElement("small", dateTime(request.createdAt)));
      entry.addEventListener("click", () => {
        this.#jsonView = "request";
        this.#detail = undefined;
        this.#select("overview");
        void this.#loadDetail({ scope, group, index });
      });
      entries.append(entry);
    }
    details.append(entries);
    return details;
  }

  #clearDetail(): void {
    this.#selection = undefined;
    this.#detail = undefined;
    this.#dialogContent.replaceChildren();
    this.#showFeedback();
  }

  #move(offset: number): void {
    if (this.#selection) void this.#loadDetail({ ...this.#selection, index: this.#selection.index + offset });
  }

  async #loadDetail(selection: RequestSelection): Promise<void> {
    const { scope, group, index } = selection;
    const request = group.requests[index];
    if (!request || this.#scope !== scope || !this.#visible) return;
    const focused = document.activeElement;
    this.#selection = selection;
    this.#detail = undefined;
    this.#title.textContent = `请求详情 · 第 ${request.turn} 轮`;
    this.#roundActions.hidden = group.requests.length < 2;
    this.#previous.disabled = index === 0;
    this.#next.disabled = index === group.requests.length - 1;
    if (focused === this.#previous && this.#previous.disabled) this.#next.focus();
    if (focused === this.#next && this.#next.disabled) this.#previous.focus();
    this.#dialogContent.replaceChildren();
    this.#pane.scrollTop = 0;
    this.#showFeedback("正在读取请求…");
    if (!this.#dialog.open) this.#dialog.showModal();
    try {
      const result = await this.#bridge.requestRecord(scope, request.id);
      if (this.#selection !== selection || !this.#dialog.open) return;
      if (!result.ok) throw new Error(result.error);
      this.#detail = result.value;
      this.#showFeedback();
      this.#renderDetail();
    } catch (error) {
      if (this.#selection === selection && this.#dialog.open) {
        this.#showFeedback(error instanceof Error ? error.message : "读取请求失败。", true);
      }
    }
  }

  #showFeedback(message = "", warning = false): void {
    this.#feedback.textContent = message;
    this.#feedback.hidden = !message;
    this.#feedback.dataset.warning = String(warning);
  }

  #select(section: RequestSection): void {
    const tab = this.#tabs.get(section);
    if (!tab) return;
    this.#section = section;
    selectDetailTab(this.#tabs.values(), tab, this.#pane);
    this.#renderDetail();
  }

  #renderDetail(): void {
    const detail = this.#detail;
    if (!detail) return;
    const { initial, round } = detail.assembly;
    switch (this.#section) {
      case "overview": this.#dialogContent.replaceChildren(overview(detail)); break;
      case "assembly": this.#dialogContent.replaceChildren(assemblyView(initial)); break;
      case "round": this.#dialogContent.replaceChildren(roundView(round)); break;
      case "json": this.#dialogContent.replaceChildren(this.#renderJson(detail)); break;
    }
    this.#pane.scrollTop = 0;
  }

  #renderJson(detail: ModelRequestDetail): HTMLElement {
    const content = document.createElement("div");
    const toolbar = document.createElement("div");
    toolbar.className = "request-json-toolbar";
    const choices = document.createElement("div");
    choices.className = "request-json-choices";
    choices.setAttribute("role", "group");
    choices.setAttribute("aria-label", "JSON 内容");
    const requestTab = textElement("button", "请求体");
    const assemblyTab = textElement("button", "组装快照");
    for (const tab of [requestTab, assemblyTab]) {
      tab.type = "button";
      tab.className = "settings-secondary";
      choices.append(tab);
    }
    const copy = textElement("button", "复制请求 JSON");
    copy.type = "button";
    copy.className = "settings-secondary";
    const notice = document.createElement("span");
    notice.setAttribute("role", "status");
    copy.addEventListener("click", async () => {
      try {
        const result = await this.#bridge.copyText(detail.request.body);
        notice.textContent = result.ok ? "已复制" : result.error;
      } catch {
        notice.textContent = "复制失败，请重试。";
      }
    });
    const actions = document.createElement("div");
    actions.className = "request-json-actions";
    actions.append(copy, notice);
    toolbar.append(choices, actions);
    const json = previewText("");
    const show = (view: JsonView) => {
      this.#jsonView = view;
      const showingRequest = view === "request";
      requestTab.setAttribute("aria-pressed", String(showingRequest));
      assemblyTab.setAttribute("aria-pressed", String(!showingRequest));
      copy.hidden = !showingRequest;
      notice.textContent = "";
      json.textContent = showingRequest ? prettyJson(detail.request.body) : JSON.stringify(detail.assembly, null, 2);
    };
    requestTab.addEventListener("click", () => show("request"));
    assemblyTab.addEventListener("click", () => show("assembly"));
    show(this.#jsonView);
    content.append(toolbar, json);
    return content;
  }
}
