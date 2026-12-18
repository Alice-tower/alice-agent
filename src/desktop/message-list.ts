import type { ExecutionSnapshot, ModelRequestScope } from "../api/contracts.ts";
import { assistantMessage } from "./assistant-message.ts";
import type { DesktopBridge } from "./bridge.ts";
import type { ChatView } from "./chat-controller.ts";
import { ChatImages } from "./chat-images.ts";
import { userMessage } from "./chat-message.ts";
import { reconcileChildren } from "./dom-reconcile.ts";
import { element } from "./request-ui.ts";

export class MessageList {
  readonly #messages = element("messages");
  readonly #title = element("conversation-title");
  readonly #bridge: DesktopBridge;
  readonly #gallery: ChatImages;
  #scope: ModelRequestScope | undefined;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#gallery = new ChatImages(bridge, this.#messages);
  }

  render(scope: ModelRequestScope | undefined, detail: ChatView | undefined, currentRun: ExecutionSnapshot | undefined) {
    const messages = this.#messages;
    // Run IDs can overlap between ordinary and persistent chats. Reuse nodes only within a chat.
    const changed = this.#scope !== scope;
    if (changed) { this.#gallery.reset(); messages.replaceChildren(); }
    this.#scope = scope;
    const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 100;
    const disclosureStates = new Map<string, boolean>();
    for (const details of messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
      const key = details.dataset.disclosureKey;
      if (key !== undefined && details.dataset.userOpen !== undefined) disclosureStates.set(key, details.dataset.userOpen === "true");
    }
    const children: HTMLElement[] = [];
    this.#title.textContent = detail?.title ?? "新对话";
    if (!detail?.messages.length && !currentRun) {
      const symbol = document.createElement("div");
      symbol.className = "welcome-symbol";
      symbol.setAttribute("aria-hidden", "true");
      symbol.textContent = "✳";
      children.push(symbol);
    }
    const runs = new Map(detail?.runs.map(run => [run.id, run]));
    if (currentRun) runs.set(currentRun.id, currentRun);
    const renderedRuns = new Set<string>();
    for (const item of detail?.messages ?? []) {
      const run = runs.get(item.runId);
      if (item.role === "assistant" && run) { children.push(assistantMessage(messages, run, this.#bridge, this.#gallery)); renderedRuns.add(run.id); }
      else if (item.role === "user") {
        const scheduled = run?.scheduledTask;
        const author = scheduled ? `定时任务 · ${scheduled.planName}` : undefined;
        children.push(userMessage(messages, item, this.#gallery, author));
      }
    }
    if (currentRun && !renderedRuns.has(currentRun.id)) {
      children.push(assistantMessage(messages, currentRun, this.#bridge, this.#gallery));
    }
    reconcileChildren(messages, children);
    for (const details of messages.querySelectorAll<HTMLDetailsElement>("details[data-disclosure-key]")) {
      const open = disclosureStates.get(details.dataset.disclosureKey ?? "");
      if (open !== undefined) { details.open = open; details.dataset.userOpen = String(open); }
    }
    if (changed || nearBottom) messages.scrollTop = messages.scrollHeight;
  }
}
