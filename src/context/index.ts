import type { ContextAssembly, ContextPreview, UserMessagePrefix } from "../api/contracts.ts";
import type { JsonObject, ProviderMessage } from "../provider/index.ts";
import type { RuntimeServices, RuntimeTool } from "../runtime/index.ts";
import { runContextRules } from "./rules.ts";
import { formatUserMessage } from "./user-message.ts";

export { formatUserMessage };

const conversationUsages = ["session-chat", "persistent-chat"] as const;
const usages = [...conversationUsages, "scheduled-task"] as const;
const catalogKindOrder = { "system-prompt": 0, "conversation-history": 1, "user-prefix": 2, tool: 3 } as const;
const inputGapThresholdMs = 30 * 60_000;
export type ContextUsage = typeof usages[number];
export type ContextConfigValue = boolean | number | string;
export type InputSourceReader = () => JsonObject | undefined;

export interface ContextCatalogEdit {
  displayName: string;
  sortOrder?: number;
}

export interface ContextCatalogItem extends Required<ContextCatalogEdit> {
  id: string;
  kind: keyof typeof catalogKindOrder;
  configType: "boolean" | "integer" | "string";
}

export interface ContextSelection {
  items: Record<string, ContextConfigValue>;
}

export interface ContextProfile extends ContextSelection {
  usage: ContextUsage;
}

interface LegacyContextProfile {
  usage: ContextUsage;
  ruleIds: string[];
  toolIds: string[];
  version?: 1;
}

export type StoredContextProfile = (ContextProfile & { version: 2 }) | LegacyContextProfile;

export interface ContextCatalogStore {
  initialize(items: readonly ContextCatalogItem[]): ContextCatalogItem[];
  update(items: readonly Pick<ContextCatalogItem, "id" | "displayName" | "sortOrder">[]): void;
}

export interface ContextProfileStore {
  load(): Promise<StoredContextProfile[] | undefined>;
  save(profiles: readonly ContextProfile[]): Promise<void>;
}

export interface ContextToolRegistration extends Required<ContextCatalogEdit> {
  id: string;
  tool: RuntimeTool;
  enabledByDefault?: boolean;
  systemSection?: string;
}

export interface ContextHistory {
  messages: ProviderMessage[];
  runs: ContextAssembly["historyRuns"];
}

interface ContextRunInput {
  usage: ContextUsage;
  readHistory(): ContextHistory;
  readPreviousInputAt(): number | undefined;
  userMessage: string;
  createdAt: number;
  readInputSource?: InputSourceReader;
}

interface ContextPreviewRunInput extends ContextRunInput, ContextSelection {
  itemId?: string;
  targetLabel?: string;
  historyAvailable?: boolean;
  sourceAvailable?: boolean;
}

interface PreparedRun extends Pick<RuntimeServices, "tools" | "allowedTools" | "prepareContext"> {
  messages: ProviderMessage[];
  userPrefix?: UserMessagePrefix;
  assembly: ContextAssembly;
}

export class ContextConfigurationError extends Error {
  readonly status: 400 | 404;

  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

function catalogItem(kind: ContextCatalogItem["kind"], { id, displayName, sortOrder }: Required<ContextCatalogEdit> & { id: string }, configType: ContextCatalogItem["configType"]): ContextCatalogItem {
  return { id, kind, displayName, sortOrder, configType };
}

function validValue(item: ContextCatalogItem, value: ContextConfigValue): boolean {
  if (item.configType === "integer") {
    return typeof value === "number" && Number.isSafeInteger(value)
      && (item.kind !== "user-prefix" || (value >= 0 && value <= 4));
  }
  return typeof value === item.configType;
}

export class ContextService {
  readonly #runRules = new Map(runContextRules.map(rule => [rule.id, rule]));
  readonly #tools: Map<string, ContextToolRegistration>;
  readonly #catalogStore: ContextCatalogStore;
  readonly #profileStore: ContextProfileStore;
  #catalog = new Map<string, ContextCatalogItem>();
  #defaultItems = new Map<string, ContextConfigValue>();
  #profiles: ContextProfile[] = [];
  #pending: Promise<unknown> = Promise.resolve();

  constructor(options: { catalog: ContextCatalogStore; profiles: ContextProfileStore; tools: readonly ContextToolRegistration[] }) {
    const ids = [...runContextRules, ...options.tools].map(item => item.id);
    if (new Set(ids).size !== ids.length || new Set(options.tools.map(({ tool }) => tool.name)).size !== options.tools.length) {
      throw new Error("Context rule IDs, tool IDs and tool protocol names must be unique.");
    }
    this.#tools = new Map(options.tools.map(tool => [tool.id, tool]));
    this.#catalogStore = options.catalog;
    this.#profileStore = options.profiles;
  }

  async initialize(): Promise<void> {
    const definitions = [
      ...runContextRules.map(rule => ({
        item: catalogItem(rule.kind, rule, typeof rule.defaultValue === "number" ? "integer" : "boolean"),
        defaultValue: rule.defaultValue,
      })),
      ...[...this.#tools.values()].map(entry => ({
        item: catalogItem("tool", entry, "boolean"),
        defaultValue: entry.enabledByDefault ?? false,
      })),
    ];
    const storedItems = new Map(this.#catalogStore.initialize(definitions.map(({ item }) => item)).map(item => [item.id, item]));
    this.#catalog = new Map(definitions.flatMap(({ item }) => {
      const stored = storedItems.get(item.id);
      return stored?.kind === item.kind ? [[item.id, { ...item, displayName: stored.displayName, sortOrder: stored.sortOrder }]] : [];
    }));
    this.#defaultItems = new Map(definitions.filter(({ item }) => this.#catalog.has(item.id)).map(({ item, defaultValue }) => [item.id, defaultValue]));
    const saved = await this.#profileStore.load();
    const savedUsages = new Set(saved?.map(profile => profile.usage));
    if (saved && (savedUsages.size !== saved.length || conversationUsages.some(usage => !savedUsages.has(usage)))) {
      throw new Error("Invalid context profiles: each conversation usage must appear once and the scheduled usage cannot repeat.");
    }
    const profiles = saved?.map(profile => profile.version === 2
      ? { usage: profile.usage, items: profile.items }
      : this.#migrateProfile(profile)) ?? [];
    for (const usage of usages) {
      if (!savedUsages.has(usage)) profiles.push({ usage, items: Object.fromEntries(this.#defaultsFor(usage)) });
    }
    for (const { items } of profiles) {
      for (const [id, value] of Object.entries(items)) {
        const item = this.#catalog.get(id);
        if (item && !validValue(item, value)) throw new Error(`Invalid stored context value for ${id}.`);
      }
    }
    if (savedUsages.size < usages.length || saved?.some(profile => profile.version !== 2)) await this.#profileStore.save(profiles);
    this.#profiles = profiles;
  }

  #migrateProfile({ usage, version, ruleIds, toolIds }: LegacyContextProfile): ContextProfile {
    const selected = [...ruleIds, ...toolIds];
    if (new Set(selected).size !== selected.length) throw new Error("Invalid context profile: duplicate item IDs.");
    const items: ContextSelection["items"] = Object.fromEntries(selected.map(id => [id, true]));
    for (const [id, defaultValue] of this.#defaultItems) {
      const kind = this.#catalog.get(id)?.kind;
      if (kind === "user-prefix" || typeof defaultValue !== "boolean") {
        items[id] = defaultValue;
      } else if (kind === "tool") {
        items[id] = toolIds.includes(id);
      } else {
        items[id] = ruleIds.includes(id) || (version === undefined && defaultValue);
      }
    }
    return { usage, items };
  }

  #defaultsFor(usage: ContextUsage) {
    return [...this.#defaultItems].map(([id, value]) =>
      [id, usage === "scheduled-task" && this.#tools.has(id) ? false : value] as const);
  }

  catalog(): ContextCatalogItem[] {
    return [...this.#catalog.values()].sort((a, b) => catalogKindOrder[a.kind] - catalogKindOrder[b.kind]
      || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id, "en"))
      .map(item => ({ ...item }));
  }

  toolNames(): string[] {
    return [...this.#tools.values()].map(({ tool }) => tool.name);
  }

  editCatalogItem(id: string, edit: ContextCatalogEdit): ContextCatalogItem {
    const existing = this.#catalog.get(id);
    if (!existing) throw new ContextConfigurationError(404, "上下文目录项不存在。");
    const next = { ...existing, displayName: edit.displayName, sortOrder: edit.sortOrder ?? existing.sortOrder };
    this.#catalogStore.update([next]);
    this.#catalog.set(id, next);
    return { ...next };
  }

  reorderCatalog(kind: ContextCatalogItem["kind"], itemIds: readonly string[]): ContextCatalogItem[] {
    const catalog = this.catalog();
    const group = catalog.filter(item => item.kind === kind);
    const invalidOrder = "排序必须包含同一分组的全部目录项，每项只能出现一次。";
    if (itemIds.length !== group.length) throw new ContextConfigurationError(400, invalidOrder);
    if (group.every((item, index) => item.id === itemIds[index])) return catalog;

    const remaining = new Map(group.map(item => [item.id, item]));
    const updated = itemIds.map((id, index) => {
      const item = remaining.get(id);
      if (!item) throw new ContextConfigurationError(400, invalidOrder);
      remaining.delete(id);
      return { ...item, sortOrder: index + 1 };
    });
    this.#catalogStore.update(updated);
    for (const item of updated) this.#catalog.set(item.id, item);
    return this.catalog();
  }

  profile(usage: ContextUsage): ContextProfile {
    const profile = this.#profiles.find(item => item.usage === usage);
    if (!profile) throw new Error(`Missing context profile for ${usage}.`);
    return {
      usage,
      items: Object.fromEntries(this.#defaultsFor(usage).map(([id, defaultValue]) => [id, profile.items[id] ?? defaultValue])),
    };
  }

  saveProfile(usage: ContextUsage, selection: ContextSelection): Promise<ContextProfile> {
    const items = { ...selection.items };
    const save = this.#pending.then(async () => {
      const values = this.#selectionValues(usage, items);
      const next = this.#profiles.map(profile => profile.usage === usage
        ? { usage, items: { ...profile.items, ...values } } : profile);
      await this.#profileStore.save(next);
      this.#profiles = next;
      return this.profile(usage);
    });
    this.#pending = save.catch(() => undefined);
    return save;
  }

  #selectionValues(usage: ContextUsage, selection: ContextSelection["items"]): ContextSelection["items"] {
    const { items } = this.profile(usage);
    for (const [id, value] of Object.entries(selection)) {
      const item = this.#catalog.get(id);
      if (!item || !Object.hasOwn(items, id) || !validValue(item, value)) {
        throw new ContextConfigurationError(400, "当前用途的上下文条目不存在或配置值无效。");
      }
      items[id] = value;
    }
    return items;
  }

  #assemble(
    { readHistory, readPreviousInputAt, userMessage, createdAt, readInputSource }: ContextRunInput,
    items: ContextSelection["items"],
    { historyAvailable = true, sourceAvailable = true, itemId }: Pick<ContextPreviewRunInput, "historyAvailable" | "sourceAvailable" | "itemId"> = {},
  ) {
    const catalog = this.catalog();
    const rules = catalog.filter(item => itemId === undefined || item.id === itemId)
      .map(item => this.#runRules.get(item.id)).filter(rule => rule !== undefined);
    const selectedTools = catalog.filter(item => items[item.id] === true).map(item => this.#tools.get(item.id)).filter(tool => tool !== undefined);
    const history = historyAvailable && rules.some(rule => rule.kind === "conversation-history" && items[rule.id] === true)
      ? readHistory() : { messages: [], runs: [] };
    const systemSections = rules.filter(rule => rule.kind === "system-prompt")
      .filter(rule => items[rule.id] === true)
      .map(rule => ({ id: rule.id, text: rule.systemSection(selectedTools) }))
      .filter(section => section.text);
    const prefixRules = sourceAvailable ? rules.filter(rule => rule.kind === "user-prefix") : [];
    const checksInputGap = prefixRules.some(rule => items[rule.id] === 3 || items[rule.id] === 4);
    const previousInputAt = checksInputGap && historyAvailable ? readPreviousInputAt() : undefined;
    const elapsedMs = previousInputAt === undefined ? undefined : createdAt - previousInputAt;
    const afterInputGap = elapsedMs !== undefined && elapsedMs > inputGapThresholdMs;
    const userPrefix: UserMessagePrefix = { temporary: [], permanent: [] };
    let position = 0;
    for (const rule of prefixRules) {
      const mode = items[rule.id];
      if (mode === true || mode === 1 || mode === 2 || (afterInputGap && (mode === 3 || mode === 4))) {
        const data = rule.data({ createdAt, readInputSource });
        if (!data || Object.keys(data).length === 0) continue;
        const lifetime = mode === 1 || mode === 3 ? "temporary" : "permanent";
        const displayName = this.#catalog.get(rule.id)?.displayName ?? rule.displayName;
        userPrefix[lifetime].push({ ruleId: rule.id, displayName, position: position++, data });
      }
    }
    const parts = [...userPrefix.temporary, ...userPrefix.permanent].sort((a, b) => a.position - b.position);
    return {
      catalog, history, systemSections, selectedTools, userPrefix, parts, afterInputGap,
      inputGap: checksInputGap ? { thresholdMs: inputGapThresholdMs, previousInputAt, elapsedMs } : undefined,
      userMessage: formatUserMessage(userMessage, parts),
    };
  }

  preview(input: ContextPreviewRunInput): ContextPreview {
    const { usage, itemId, createdAt, targetLabel, historyAvailable = true, sourceAvailable = true } = input;
    const items = this.#selectionValues(usage, input.items);
    if (itemId !== undefined && !Object.hasOwn(items, itemId)) {
      throw new ContextConfigurationError(404, "上下文目录项不存在。");
    }
    const { catalog, history, systemSections, selectedTools, userPrefix, parts, afterInputGap, userMessage } =
      this.#assemble(input, items, { historyAvailable, sourceAvailable, itemId });
    const sections = catalog.filter(item => itemId === undefined || item.id === itemId)
      .map(({ id, kind, displayName }): ContextPreview["sections"][number] => {
        const value = items[id];
        if (value === undefined) throw new Error(`Missing context value for ${id}.`);
        const section = { id, kind, displayName, value };
        if (value === false || value === 0) return { ...section, status: "disabled" };

        switch (kind) {
          case "system-prompt": {
            const text = systemSections.find(part => part.id === id)?.text;
            if (text) return { ...section, status: "applied", text };
            break;
          }
          case "conversation-history":
            if (!historyAvailable) return { ...section, status: "target-required" };
            if (history.messages.length > 0) return { ...section, status: "applied", text: JSON.stringify(history.messages, null, 2) };
            break;
          case "user-prefix": {
            if (!sourceAvailable) return { ...section, status: "target-required" };
            if ((value === 3 || value === 4) && !afterInputGap) {
              return { ...section, status: historyAvailable ? "gap-not-met" : "target-required" };
            }
            const part = parts.find(part => part.ruleId === id);
            if (part) return {
              ...section, status: "applied", text: JSON.stringify(part.data, null, 2),
              lifetime: userPrefix.temporary.includes(part) ? "temporary" : "permanent",
            };
            break;
          }
          case "tool": {
            const tool = selectedTools.find(entry => entry.id === id)?.tool;
            if (tool) {
              const { name, description, parameters } = tool;
              return { ...section, status: "applied", text: JSON.stringify({ name, description, parameters }, null, 2) };
            }
          }
        }
        return { ...section, status: "no-content" };
      });
    return {
      evaluatedAt: createdAt, targetLabel, sections,
      ...(itemId === undefined && userMessage && { userMessage }),
    };
  }

  prepareRun(input: ContextRunInput): PreparedRun {
    const { items } = this.profile(input.usage);
    const { catalog, history, systemSections, selectedTools, userPrefix, parts, inputGap, userMessage } = this.#assemble(input, items);
    const systemPrompt = systemSections.map(section => section.text).join("\n\n");
    const systemMessages: ProviderMessage[] = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
    const applied = new Set([
      ...systemSections.map(section => section.id), ...parts.map(part => part.ruleId), ...selectedTools.map(tool => tool.id),
    ]);
    return {
      messages: [...systemMessages, ...history.messages, { role: "user", content: userMessage }],
      userPrefix: parts.length ? userPrefix : undefined,
      tools: selectedTools.map(({ tool }) => tool),
      allowedTools: selectedTools.map(({ tool }) => tool.name),
      assembly: {
        rules: catalog.map(({ id, kind, displayName }) => {
          const value = items[id];
          if (value === undefined) throw new Error(`Missing context value for ${id}.`);
          return { id, kind, displayName, value, applied: kind === "conversation-history" ? history.messages.length > 0 : applied.has(id) };
        }),
        historyMessages: history.messages.length,
        historyRuns: history.runs,
        userPrefix: parts.map(({ ruleId, data }) => ({
          ruleId, data, lifetime: userPrefix.temporary.some(part => part.ruleId === ruleId) ? "temporary" : "permanent",
        })),
        ...(inputGap && { inputGap }),
      },
    };
  }
}
