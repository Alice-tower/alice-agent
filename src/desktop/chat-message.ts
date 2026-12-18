import type { ChatMessage, UserMessagePrefix } from "../api/contracts.ts";
import type { ChatImages } from "./chat-images.ts";
import { reuseChild } from "./dom-reconcile.ts";

const defaultPrefixNames = new Map([
  ["rule.input-source", "输入来源"],
  ["rule.message-time", "消息时间"],
]);

const messageTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function message(role: "user" | "assistant") {
  const article = document.createElement("article");
  article.className = `message ${role}`;
  article.dataset.role = role;
  return article;
}

export function messageLabel(author: string, createdAt: number | undefined) {
  const label = document.createElement("div");
  label.className = "message-label";
  const name = document.createElement("span");
  name.textContent = author;
  label.append(name);
  if (createdAt !== undefined) {
    const iso = new Date(createdAt).toJSON();
    if (iso) {
      const time = document.createElement("time");
      time.dateTime = iso;
      time.textContent = messageTime.format(createdAt);
      label.append(time);
    }
  }
  return label;
}

export function disclosure(key: string, open = false) {
  const details = document.createElement("details");
  details.dataset.disclosureKey = key;
  details.open = open;
  details.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest("summary")?.parentElement === details) {
      details.dataset.userOpen = String(!details.open);
    }
  });
  return details;
}

function prefixDetails(id: string, prefix: UserMessagePrefix) {
  const parts = [
    ...prefix.temporary.map(part => ({ ...part, lifetime: "临时" })),
    ...prefix.permanent.map(part => ({ ...part, lifetime: "永久" })),
  ].sort((a, b) => a.position - b.position);
  if (!parts.length) return;

  const details = disclosure(`user-prefix:${id}`);
  details.className = "message-prefix";
  const summary = document.createElement("summary");
  const list = document.createElement("dl");
  const names: string[] = [];
  for (const part of parts) {
    const name = part.displayName ?? defaultPrefixNames.get(part.ruleId) ?? part.ruleId;
    names.push(name);
    const label = document.createElement("dt");
    const title = document.createElement("span");
    title.textContent = name;
    const badge = document.createElement("small");
    badge.textContent = part.lifetime;
    label.append(title, badge);
    const value = document.createElement("dd");
    const json = document.createElement("pre");
    json.textContent = JSON.stringify(part.data, null, 2);
    value.append(json);
    list.append(label, value);
  }
  const ruleNames = document.createElement("span");
  ruleNames.textContent = ` · ${names.join("、")}`;
  summary.append("前置", ruleNames);
  details.append(summary, list);
  return details;
}

export function userMessage(parent: HTMLElement, item: Extract<ChatMessage, { role: "user" }>, gallery: ChatImages, author?: string) {
  const { id, text, createdAt, userPrefix } = item;
  return reuseChild(parent, `user:${id}`, JSON.stringify([text, author, createdAt, userPrefix, item.images]), () => {
    const article = message("user");
    const bubble = document.createElement("div");
    bubble.className = "user-bubble";
    const body = document.createElement("div");
    body.className = "message-body";
    body.textContent = text;
    const details = userPrefix && prefixDetails(id, userPrefix);
    if (details) bubble.append(details);
    if (text) bubble.append(body);
    if (item.images) bubble.append(gallery.row(item.images));
    article.append(messageLabel(author ?? "你", createdAt), bubble);
    return article;
  });
}
