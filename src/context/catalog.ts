import { randomUUID } from "node:crypto";
import type { ContextCatalogEdit, ContextCatalogItem, SystemPromptInput } from "../api/contracts.ts";
import type { ContextConfigValue, ContextToolRegistration, ContextUsage } from "./index.ts";
import { runContextRules } from "./rules.ts";

type SystemPrompt = Extract<ContextCatalogItem, { kind: "system-prompt" }>;
type RegisteredItem = Exclude<ContextCatalogItem, SystemPrompt>;
const kindOrder = { "system-prompt": 0, "conversation-history": 1, "user-prefix": 2, tool: 3 };

export const initialSystemPrompt: Readonly<SystemPrompt> = {
  id: "rule.system-prompt", kind: "system-prompt", configType: "boolean",
  displayName: "基础系统提示", sortOrder: -20, content: "你是用户的私人助理。请用中文简洁回答。",
};

export interface ContextCatalogStore {
  initialize(items: readonly RegisteredItem[]): ContextCatalogItem[];
  insertPrompt(item: SystemPrompt): void;
  deletePrompt(id: string): void;
  update(items: readonly ContextCatalogItem[]): void;
}

export class ContextConfigurationError extends Error {
  readonly status: 400 | 404;

  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

export class ContextCatalog {
  readonly #store: ContextCatalogStore;
  readonly #entries = new Map<string, { item: ContextCatalogItem; defaultValue: ContextConfigValue }>();

  constructor(store: ContextCatalogStore) {
    this.#store = store;
  }

  initialize(tools: readonly ContextToolRegistration[]) {
    const definitions = new Map<string, { item: RegisteredItem; defaultValue: ContextConfigValue }>();
    definitions.set("rule.history", {
      item: { id: "rule.history", kind: "conversation-history", displayName: "会话历史", configType: "boolean" }, defaultValue: true,
    });
    for (const { id, displayName, sortOrder, kind, defaultValue } of runContextRules) {
      const configType = typeof defaultValue === "number" ? "integer" : "boolean";
      definitions.set(id, { item: { id, displayName, sortOrder, kind, configType }, defaultValue });
    }
    for (const { id, displayName, sortOrder, enabledByDefault } of tools) {
      definitions.set(id, {
        item: { id, displayName, sortOrder, kind: "tool", configType: "boolean" },
        defaultValue: enabledByDefault ?? false,
      });
    }
    const stored = this.#store.initialize([...definitions.values()].map(({ item }) => item));
    this.#entries.clear();
    for (const item of stored) {
      const definition = definitions.get(item.id);
      if (item.kind === "system-prompt") {
        if (definition) throw new Error("System prompt ID conflicts with a registered context item.");
        this.#entries.set(item.id, { item, defaultValue: item.id === initialSystemPrompt.id });
      } else if (definition?.item.kind === item.kind) {
        this.#entries.set(item.id, { item, defaultValue: definition.defaultValue });
      }
    }
  }

  defaults(usage: ContextUsage) {
    return [...this.#entries.values()].filter(({ item }) => item.kind !== "conversation-history").map(({ item, defaultValue }) =>
      [item.id, usage === "scheduled-task" && item.kind === "tool" ? false : defaultValue] as const);
  }

  get(id: string) { return this.#entries.get(id)?.item; }

  list(): ContextCatalogItem[] {
    return [...this.#entries.values()].map(({ item }) => ({ ...item }))
      .sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id, "en"));
  }

  createPrompt({ displayName, content }: SystemPromptInput): SystemPrompt {
    const last = this.list().findLast(item => item.kind === "system-prompt");
    const item: SystemPrompt = {
      id: `prompt.${randomUUID()}`, kind: "system-prompt", configType: "boolean",
      displayName, content, sortOrder: (last?.sortOrder ?? 0) + 1,
    };
    if (!Number.isSafeInteger(item.sortOrder)) throw new ContextConfigurationError(400, "排序值过大，请先调整提示词顺序。");
    this.#store.insertPrompt(item);
    this.#entries.set(item.id, { item, defaultValue: false });
    return { ...item };
  }

  deletePrompt(id: string) {
    if (this.get(id)?.kind !== "system-prompt") throw new ContextConfigurationError(404, "系统提示词不存在。");
    this.#store.deletePrompt(id);
    this.#entries.delete(id);
  }

  edit(id: string, edit: ContextCatalogEdit): ContextCatalogItem {
    const entry = this.#entries.get(id);
    if (!entry) throw new ContextConfigurationError(404, "上下文目录项不存在。");
    const next = { ...entry.item, displayName: edit.displayName };
    if (edit.sortOrder !== undefined) {
      if (next.kind === "conversation-history") throw new ContextConfigurationError(400, "会话历史位置固定。");
      next.sortOrder = edit.sortOrder;
    }
    if (edit.content !== undefined) {
      if (next.kind !== "system-prompt") throw new ContextConfigurationError(400, "只有系统提示词可以编辑正文。");
      next.content = edit.content;
    }
    this.#store.update([next]);
    entry.item = next;
    return { ...next };
  }

  reorder(kind: ContextCatalogItem["kind"], itemIds: readonly string[]): ContextCatalogItem[] {
    if (kind === "conversation-history") throw new ContextConfigurationError(400, "会话历史位置固定。");
    const catalog = this.list();
    const group = catalog.filter(item => item.kind === kind);
    const invalidOrder = "排序必须包含同一分组的全部目录项，每项只能出现一次。";
    if (itemIds.length !== group.length || new Set(itemIds).size !== group.length) throw new ContextConfigurationError(400, invalidOrder);
    if (group.every((item, index) => item.id === itemIds[index])) return catalog;
    const updated = itemIds.map((id, index) => {
      const entry = this.#entries.get(id);
      if (!entry || entry.item.kind !== kind) throw new ContextConfigurationError(400, invalidOrder);
      return { entry, item: { ...entry.item, sortOrder: index + 1 } };
    });
    this.#store.update(updated.map(({ item }) => item));
    for (const { entry, item } of updated) entry.item = item;
    return this.list();
  }
}
