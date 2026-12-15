import { isRunActive, type ExecutionSnapshot, type ModelRequestScope } from "../api/contracts.ts";
import { assistantMessage, runStatus } from "./assistant-message.ts";
import type { DesktopBridge } from "./bridge.ts";
import type { ChatView } from "./chat-controller.ts";
import { userMessage } from "./chat-message.ts";
import { reconcileChildren } from "./dom-reconcile.ts";
import { element } from "./request-ui.ts";

export class MessageList {
  readonly #messages = element("messages");
  readonly #title = element("conversation-title");
  readonly #status = element("run-status");
  readonly #bridge: DesktopBridge;
  readonly #onExample: (text: string) => void;
  #scope: ModelRequestScope | undefined;

  constructor(bridge: DesktopBridge, onExample: (text: string) => void) {
    this.#bridge = bridge;
    this.#onExample = onExample;
  }

  render(scope: ModelRequestScope | undefined, detail: ChatView | undefined, currentRun: ExecutionSnapshot | undefined, connected: boolean) {
    const messages = this.#messages;
    // Run IDs can overlap between ordinary and persistent chats. Reuse nodes only within a chat.
    const changed = this.#scope !== scope;
    if (changed) messages.replaceChildren();
    this.#scope = scope;
    const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 100;
    const disclosureStates = new Map<string, boolean>();
    for (const details of messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
      const key = details.dataset.disclosureKey;
      if (key !== undefined && details.dataset.userOpen !== undefined) disclosureStates.set(key, details.dataset.userOpen === "true");
    }
    const children: HTMLElement[] = [];
    this.#title.textContent = detail?.title ?? "新的灵感，从这里开始";
    if (!detail?.messages.length && !currentRun) {
      const welcome = document.createElement("div"); welcome.className = "welcome";
      const symbol = document.createElement("div"); symbol.className = "welcome-symbol"; symbol.textContent = "✳";
      const heading = document.createElement("h1"); heading.textContent = "有什么想一起完成的？";
      const body = document.createElement("p"); body.textContent = connected ? "开始一段对话，Alice 会在你的后端上思考与执行。" : "连接你的后端，让 Alice 开始工作。";
      const example = document.createElement("button"); example.className = "example"; example.textContent = "读取后端当前时间，计算今天还剩多久";
      example.disabled = !connected;
      example.addEventListener("click", () => this.#onExample(example.textContent ?? ""));
      welcome.append(symbol, heading, body, example); children.push(welcome);
    }
    const runs = new Map(detail?.runs.map(run => [run.id, run]));
    if (currentRun) runs.set(currentRun.id, currentRun);
    const renderedRuns = new Set<string>();
    for (const item of detail?.messages ?? []) {
      const run = runs.get(item.runId);
      if (item.role === "assistant" && run) { children.push(assistantMessage(messages, run, this.#bridge)); renderedRuns.add(run.id); }
      else if (item.role === "user") {
        const scheduled = run?.scheduledTask;
        const author = scheduled ? `定时任务 · ${scheduled.planName}` : undefined;
        children.push(userMessage(messages, item, author));
      }
    }
    if (currentRun && !renderedRuns.has(currentRun.id)) {
      children.push(assistantMessage(messages, currentRun, this.#bridge));
    }
    reconcileChildren(messages, children);
    for (const details of messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
      const open = disclosureStates.get(details.dataset.disclosureKey ?? "");
      if (open !== undefined) { details.open = open; details.dataset.userOpen = String(open); }
    }
    this.#status.textContent = currentRun ? runStatus(currentRun) : "";
    this.#status.className = isRunActive(currentRun?.status) ? "run-status active" : "run-status";
    if (changed || nearBottom) messages.scrollTop = messages.scrollHeight;
  }
}
