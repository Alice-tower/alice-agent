import type { Conversation, ModelRequestScope } from "../api/contracts.ts";
import { reconcileChildren } from "./dom-reconcile.ts";
import { element } from "./request-ui.ts";

export class ConversationList {
  readonly #new = element<HTMLButtonElement>("new-conversation");
  readonly #persistent = element<HTMLButtonElement>("persistent-chat");
  readonly #list = element("conversation-list");
  readonly #select: (scope: ModelRequestScope) => void;

  constructor(create: () => void, select: (scope: ModelRequestScope) => void) {
    this.#select = select;
    this.#new.addEventListener("click", create);
    this.#persistent.addEventListener("click", () => select("persistent-chat"));
  }

  setEnabled(enabled: boolean) {
    this.#new.disabled = this.#persistent.disabled = !enabled;
    for (const button of this.#list.querySelectorAll<HTMLButtonElement>("button")) button.disabled = !enabled;
  }

  render(conversations: readonly Conversation[], selected: ModelRequestScope | undefined, connected: boolean) {
    this.#persistent.classList.toggle("selected", selected === "persistent-chat");
    this.#persistent.setAttribute("aria-current", String(selected === "persistent-chat"));
    if (!conversations.length) {
      const empty = document.createElement("p"); empty.className = "list-empty"; empty.textContent = connected ? "开始第一段对话" : "连接后查看你的会话";
      this.#list.replaceChildren(empty);
      return;
    }

    const focused = document.activeElement;
    const existing = new Map(Array.from(this.#list.querySelectorAll<HTMLButtonElement>("button[data-conversation-id]"),
      button => [button.dataset.conversationId, button] as const));
    const buttons = conversations.map(conversation => {
      const previous = existing.get(conversation.id);
      const button = previous ?? document.createElement("button");
      const title = previous?.firstElementChild ?? document.createElement("span");
      const date = previous?.lastElementChild ?? document.createElement("small");
      if (!previous) {
        button.className = "conversation-item";
        button.dataset.conversationId = conversation.id;
        button.dataset.testid = "conversation-item";
        button.append(title, date);
        button.addEventListener("click", () => this.#select(conversation.id));
      }
      button.classList.toggle("selected", selected === conversation.id);
      button.disabled = this.#new.disabled;
      if (title.textContent !== conversation.title) title.textContent = conversation.title;
      const dateLabel = new Date(conversation.updatedAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
      if (date.textContent !== dateLabel) date.textContent = dateLabel;
      return button;
    });
    reconcileChildren(this.#list, buttons);
    if (focused instanceof HTMLButtonElement && !focused.disabled && this.#list.contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }
}
