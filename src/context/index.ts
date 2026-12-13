import type { ContextCatalogEdit, ContextCatalogItem, SystemPromptInput, ContextAssembly, ContextPreview, UserMessagePrefix } from "../api/contracts.ts";
import type { JsonObject, ProviderMessage } from "../provider/index.ts";
import type { RuntimeServices, RuntimeTool } from "../runtime/index.ts";
import { runContextRules } from "./rules.ts";
import { formatUserMessage } from "./user-message.ts";
import { ContextCatalog, ContextConfigurationError, initialSystemPrompt, type ContextCatalogStore } from "./catalog.ts";

export { formatUserMessage, ContextConfigurationError, initialSystemPrompt };
export type { ContextCatalogStore, ContextCatalogItem };

const conversationUsages = ["session-chat", "persistent-chat"] as const;
const usages = [...conversationUsages, "scheduled-task"] as const;
const inputGapThresholdMs = 30 * 60_000;
export type ContextUsage = typeof usages[number];
export type ContextConfigValue = boolean | number | string;
export type InputSourceReader = () => JsonObject | undefined;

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

export interface ContextProfileStore {
  load(): Promise<StoredContextProfile[] | undefined>;
  save(profiles: readonly ContextProfile[]): Promise<void>;
}

export interface ContextToolRegistration {
  displayName: string;
  sortOrder: number;
  id: string;
  tool: RuntimeTool;
  enabledByDefault?: boolean;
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
  readonly #catalog: ContextCatalog;
  readonly #profileStore: ContextProfileStore;
  #profiles: ContextProfile[] = [];
  #pending: Promise<unknown> = Promise.resolve();

  constructor(options: { catalog: ContextCatalogStore; profiles: ContextProfileStore; tools: readonly ContextToolRegistration[] }) {
    const ids = [...runContextRules, ...options.tools].map(item => item.id);
    if (new Set(ids).size !== ids.length || new Set(options.tools.map(({ tool }) => tool.name)).size !== options.tools.length) {
      throw new Error("Context rule IDs, tool IDs and tool protocol names must be unique.");
    }
    this.#tools = new Map(options.tools.map(tool => [tool.id, tool]));
    this.#catalog = new ContextCatalog(options.catalog);
    this.#profileStore = options.profiles;
  }

  async initialize(): Promise<void> {
    this.#catalog.initialize([...this.#tools.values()]);
    const saved = await this.#profileStore.load();
    const savedUsages = new Set(saved?.map(profile => profile.usage));
    if (saved && (savedUsages.size !== saved.length || conversationUsages.some(usage => !savedUsages.has(usage)))) {
      throw new Error("Invalid context profiles: each conversation usage must appear once and the scheduled usage cannot repeat.");
    }
    const profiles = saved?.map(profile => profile.version === 2
      ? { usage: profile.usage, items: { ...profile.items } }
      : this.#migrateProfile(profile)) ?? [];
    for (const usage of usages) {
      if (!savedUsages.has(usage)) profiles.push({ usage, items: Object.fromEntries(this.#catalog.defaults(usage)) });
    }
    const removed = this.#prunePromptSelections(profiles);
    for (const { items } of profiles) {
      for (const [id, value] of Object.entries(items)) {
        const item = this.#catalog.get(id);
        if (item && !validValue(item, value)) throw new Error(`Invalid stored context value for ${id}.`);
      }
    }
    if (removed || savedUsages.size < usages.length || saved?.some(profile => profile.version !== 2)) await this.#profileStore.save(profiles);
    this.#profiles = profiles;
  }

  // SQLite owns prompt existence. Prune stale file references on startup or the next profile write.
  #prunePromptSelections(profiles: ContextProfile[]) {
    let removed = false;
    for (const { items } of profiles) {
      for (const id of Object.keys(items)) {
        if (!this.#catalog.get(id) && (id.startsWith("prompt.") || id === initialSystemPrompt.id || id === "rule.tool-instructions")) {
          delete items[id];
          removed = true;
        }
      }
    }
    return removed;
  }

  #migrateProfile({ usage, version, ruleIds, toolIds }: LegacyContextProfile): ContextProfile {
    const selected = [...ruleIds, ...toolIds];
    if (new Set(selected).size !== selected.length) throw new Error("Invalid context profile: duplicate item IDs.");
    const items: ContextSelection["items"] = Object.fromEntries(selected.map(id => [id, true]));
    for (const [id, defaultValue] of this.#catalog.defaults(usage)) {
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

  catalog() { return this.#catalog.list(); }
  createSystemPrompt(input: SystemPromptInput) { return this.#catalog.createPrompt(input); }
  deleteSystemPrompt(id: string) { this.#catalog.deletePrompt(id); }
  editCatalogItem(id: string, edit: ContextCatalogEdit) { return this.#catalog.edit(id, edit); }
  reorderCatalog(kind: ContextCatalogItem["kind"], itemIds: readonly string[]) { return this.#catalog.reorder(kind, itemIds); }

  toolNames(): string[] {
    return [...this.#tools.values()].map(({ tool }) => tool.name);
  }

  profile(usage: ContextUsage): ContextProfile {
    const profile = this.#profiles.find(item => item.usage === usage);
    if (!profile) throw new Error(`Missing context profile for ${usage}.`);
    return {
      usage,
      items: Object.fromEntries(this.#catalog.defaults(usage).map(([id, defaultValue]) => [id, profile.items[id] ?? defaultValue])),
    };
  }

  saveProfile(usage: ContextUsage, selection: ContextSelection): Promise<ContextProfile> {
    const items = { ...selection.items };
    const save = this.#pending.then(async () => {
      const values = this.#selectionValues(usage, items);
      const next = this.#profiles.map(profile => ({
        usage: profile.usage, items: { ...profile.items, ...(profile.usage === usage && values) },
      }));
      this.#prunePromptSelections(next);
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
    const selected = catalog.filter(item => itemId === undefined || item.id === itemId);
    const rules = selected.map(item => this.#runRules.get(item.id)).filter(rule => rule !== undefined);
    const selectedTools = catalog.filter(item => items[item.id] === true).map(item => this.#tools.get(item.id)).filter(tool => tool !== undefined);
    const history = historyAvailable && rules.some(rule => rule.kind === "conversation-history" && items[rule.id] === true)
      ? readHistory() : { messages: [], runs: [] };
    const prompts = selected.flatMap(item => item.kind === "system-prompt" && items[item.id] === true
      ? [{ id: item.id, text: item.content }] : []);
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
      catalog, history, prompts, selectedTools, userPrefix, parts, afterInputGap,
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
    const { catalog, history, prompts, selectedTools, userPrefix, parts, afterInputGap, userMessage } =
      this.#assemble(input, items, { historyAvailable, sourceAvailable, itemId });
    const sections = catalog.filter(item => itemId === undefined || item.id === itemId)
      .map(({ id, kind, displayName }): ContextPreview["sections"][number] => {
        const value = items[id];
        if (value === undefined) throw new Error(`Missing context value for ${id}.`);
        const section = { id, kind, displayName, value };
        if (value === false || value === 0) return { ...section, status: "disabled" };

        switch (kind) {
          case "system-prompt": {
            const text = prompts.find(part => part.id === id)?.text;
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
    const { catalog, history, prompts, selectedTools, userPrefix, parts, inputGap, userMessage } = this.#assemble(input, items);
    const systemPrompt = prompts.map(section => section.text).join("\n\n");
    const systemMessages: ProviderMessage[] = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
    const applied = new Set([
      ...prompts.map(section => section.id), ...parts.map(part => part.ruleId), ...selectedTools.map(tool => tool.id),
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
