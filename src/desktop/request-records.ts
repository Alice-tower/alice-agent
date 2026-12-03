import type { ModelRequestDetail, ModelRequestGroup, ModelRequestScope } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { modelParameterSummary } from "./model-parameters.ts";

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

function ruleValue(rule: ModelRequestDetail["assembly"]["initial"]["rules"][number]): string {
  if (typeof rule.value === "boolean") return rule.value ? "开" : "关";
  if (rule.kind === "user-prefix" && typeof rule.value === "number") {
    return ["关", "临时", "永久", "按间隔临时", "按间隔永久"][rule.value] ?? String(rule.value);
  }
  return String(rule.value);
}

export class RequestRecords {
  readonly #status = element("request-records-status");
  readonly #refresh = element<HTMLButtonElement>("refresh-request-records");
  readonly #list = element("request-records-list");
  readonly #dialog = element<HTMLDialogElement>("request-record-dialog");
  readonly #dialogContent = element("request-record-dialog-content");
  readonly #bridge: DesktopBridge;
  #scope: ModelRequestScope | undefined;
  #visible = false;
  #generation = 0;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#refresh.addEventListener("click", () => { void this.refresh(); });
    this.#dialog.addEventListener("close", () => { if (!this.#dialog.open) this.#dialogContent.replaceChildren(); });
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
    this.#dialogContent.replaceChildren();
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
      this.#list.replaceChildren(...result.value.map(group => this.#group(scope, group)));
      this.#status.textContent = result.value.length ? "" : "暂无请求记录。";
    } catch (error) {
      if (generation === this.#generation) this.#status.textContent = error instanceof Error ? error.message : "读取请求记录失败。";
    } finally {
      if (generation === this.#generation) this.#refresh.disabled = false;
    }
  }

  #group(scope: ModelRequestScope, group: ModelRequestGroup): HTMLDetailsElement {
    const details = document.createElement("details");
    details.className = "request-group";
    const summary = document.createElement("summary");
    summary.append(textElement("span", group.inputPreview), textElement("small", `${dateTime(group.inputCreatedAt)} · ${group.requests.length} 次请求`));
    details.append(summary);
    for (const request of group.requests) {
      const entry = document.createElement("details");
      entry.className = "request-entry";
      const heading = textElement("summary", `第 ${request.turn} 轮 · ${request.model}`);
      heading.append(textElement("small", dateTime(request.createdAt)));
      const body = document.createElement("div");
      entry.addEventListener("toggle", () => {
        if (entry.open && !body.hasChildNodes()) void this.#loadDetail(scope, request.id, body);
      });
      entry.append(heading, body);
      details.append(entry);
    }
    return details;
  }

  async #loadDetail(scope: ModelRequestScope, id: string, body: HTMLElement): Promise<void> {
    body.textContent = "正在读取请求…";
    try {
      const result = await this.#bridge.requestRecord(scope, id);
      if (this.#scope !== scope || !body.isConnected) return;
      if (!result.ok) throw new Error(result.error);
      body.replaceChildren(this.#detail(result.value, true));
    } catch (error) {
      if (this.#scope === scope && body.isConnected) body.textContent = error instanceof Error ? error.message : "读取请求失败。";
    }
  }

  #detail(detail: ModelRequestDetail, inline: boolean): HTMLElement {
    const { initial, policy, round } = detail.assembly;
    const node = document.createElement("div");
    node.className = "request-detail";
    const toolbar = document.createElement("div");
    toolbar.className = "request-detail-actions";
    const copy = textElement("button", "复制请求 JSON");
    copy.type = "button";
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
    toolbar.append(copy);
    if (inline) {
      const expand = textElement("button", "放大查看");
      expand.type = "button";
      expand.addEventListener("click", () => {
        this.#dialogContent.replaceChildren(this.#detail(detail, false));
        this.#dialog.showModal();
      });
      toolbar.append(expand);
    }
    toolbar.append(notice);
    const modelPolicy = document.createElement("details");
    modelPolicy.append(
      textElement("summary", `模型策略 · ${policy.name}`),
      textElement("p", `${policy.providerName} · ${policy.model} · ${modelParameterSummary(policy.parameters)}`),
    );
    const rules = document.createElement("ul");
    for (const rule of initial.rules) {
      const effect = rule.applied ? "已加入" : "未加入";
      rules.append(textElement("li", `${rule.displayName} · ${ruleValue(rule)} · ${effect}`));
    }
    node.append(toolbar, modelPolicy, textElement("h3", "组装决策"), rules,
      textElement("p", `历史消息 ${initial.historyMessages} 条 · 本轮组装 ${round.messageRoles.length} 条`));
    if (initial.historyRuns.length) {
      const history = document.createElement("details");
      const inputs = document.createElement("ul");
      for (const source of initial.historyRuns) inputs.append(textElement("li", `${source.inputPreview} · ${source.messageCount} 条消息`));
      history.append(textElement("summary", "历史来源"), inputs);
      node.append(history);
    }
    if (initial.inputGap) {
      const { elapsedMs, thresholdMs } = initial.inputGap;
      const interval = elapsedMs === undefined ? "首次输入" : `间隔 ${Number((elapsedMs / 60_000).toFixed(2))} 分钟`;
      node.append(textElement("p", `${interval} · 超过 ${thresholdMs / 60_000} 分钟时注入`));
    }
    if (round.tools.length) node.append(textElement("p", `可用工具　${round.tools.join("、")}`));
    if (round.toolResults.length) node.append(textElement("p", `工具结果　${round.toolResults.map(result => result.name).join("、")}`));
    const assembly = document.createElement("details");
    assembly.append(textElement("summary", "组装快照 JSON"), textElement("pre", JSON.stringify(detail.assembly, null, 2)));
    const request = document.createElement("details");
    request.open = true;
    request.append(textElement("summary", "请求 JSON"), textElement("p", `${detail.request.method} ${detail.request.url}`),
      textElement("pre", prettyJson(detail.request.body)));
    node.append(assembly, request);
    return node;
  }
}
