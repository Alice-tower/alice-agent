import type { ModelRequestGroup, ModelRequestScope } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { reconcileChildren, reuseChild } from "./dom-reconcile.ts";
import { dateTime, element, textElement } from "./request-ui.ts";
import { RequestViewer } from "./request-viewer.ts";
import { requestUsageLine } from "./token-usage.ts";

export class RequestRecords {
  readonly #status = element("request-records-status");
  readonly #refresh = element<HTMLButtonElement>("refresh-request-records");
  readonly #list = element("request-records-list");
  readonly #viewer: RequestViewer;
  readonly #bridge: DesktopBridge;
  #scope: ModelRequestScope | undefined;
  #visible = false;
  #generation = 0;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#refresh.addEventListener("click", () => { void this.refresh(); });
    this.#viewer = new RequestViewer(bridge);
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
    this.#viewer.reset();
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
      this.#viewer.refreshUsage(result.value);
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
      entry.append(textElement("span", `第 ${request.turn} 轮 · ${request.model}`),
        requestUsageLine(request), textElement("small", dateTime(request.createdAt)));
      entry.addEventListener("click", () => this.#viewer.open(scope, group, index));
      entries.append(entry);
    }
    details.append(entries);
    return details;
  }
}
