import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DeepSeekModelParametersSchema, ProviderDetailsSchema, ProviderInputSchema, ProviderTestInputSchema, ModelPolicyInputSchema, ModelPolicySchema, ModelUsageSchema, ModelUsageDetailsSchema, ModelUsageInputSchema, type ModelSettings, type ModelPolicyInput, type ModelPolicy, type ModelUsage, type ModelUsageInput, type ProviderDetails, type ProviderInput, type ProviderTestInput } from "../api/contracts.ts";
import type { ModelResolver, ResolvedModel } from "./contracts.ts";
import type { ProviderRegistry } from "./registry.ts";

export const ProviderRecordSchema = ProviderDetailsSchema.omit({ hasApiKey: true }).extend({
  secretRef: z.string().regex(/^provider-[a-f0-9-]{36}$/).optional(),
});
export type ProviderRecord = z.infer<typeof ProviderRecordSchema>;
export const ModelConfigurationRecordSchema = z.strictObject({
  providers: z.array(ProviderRecordSchema), policies: z.array(ModelPolicySchema), usages: z.array(ModelUsageDetailsSchema),
});
export type ModelConfigurationRecord = z.infer<typeof ModelConfigurationRecordSchema>;
export interface ModelConfigurationStore {
  load(): Promise<ModelConfigurationRecord>;
  save(record: ModelConfigurationRecord): Promise<void>;
}
export function emptyModelConfiguration(): ModelConfigurationRecord {
  return { providers: [], policies: [], usages: ModelUsageSchema.options.map(usage => ({ usage, primaryPolicyId: null })) };
}
export interface ProviderCredentials {
  read(name: string): Promise<string | undefined>;
  write(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}
export class ModelConfigurationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** Backend-owned configuration. Credentials are write-only to callers. */
export class ModelConfiguration implements ModelResolver {
  #state = emptyModelConfiguration();
  #pending: Promise<unknown> = Promise.resolve();
  readonly #registry: ProviderRegistry;
  readonly #store: ModelConfigurationStore;
  readonly #credentials: ProviderCredentials;
  constructor(registry: ProviderRegistry, store: ModelConfigurationStore, credentials: ProviderCredentials) {
    this.#registry = registry; this.#store = store; this.#credentials = credentials;
  }

  async initialize(): Promise<void> {
    const state = ModelConfigurationRecordSchema.parse(await this.#store.load());
    if (new Set(state.providers.map(record => record.id)).size !== state.providers.length
      || new Set(state.policies.map(record => record.id)).size !== state.policies.length
      || new Set(state.usages.map(record => record.usage)).size !== state.usages.length
      || state.policies.some(policy => !state.providers.some(provider => provider.id === policy.providerId))
      || state.usages.some(usage => usage.primaryPolicyId && !state.policies.some(policy => policy.id === usage.primaryPolicyId))) {
      throw new Error("Invalid model configuration references.");
    }
    if (state.policies.some(policy => state.providers.find(provider => provider.id === policy.providerId)?.protocol === "deepseek"
      && !DeepSeekModelParametersSchema.safeParse(policy.parameters).success)) throw new Error("Invalid DeepSeek model parameters.");
    for (const record of state.providers) {
      const apiKey = await this.#key(record);
      this.#registry.add({ id: record.id, protocol: record.protocol, baseUrl: record.baseUrl,
        settings: { maxTokensField: record.maxTokensField }, ...(apiKey ? { apiKey } : {}) });
    }
    this.#state = state;
  }
  settings(): ModelSettings {
    return { providers: this.list(), policies: structuredClone(this.#state.policies), usages: structuredClone(this.#state.usages) };
  }
  list(): ProviderDetails[] {
    return this.#state.providers.map(({ secretRef, ...record }) => ({ ...structuredClone(record), hasApiKey: !!secretRef }));
  }
  #record(id: string): ProviderRecord {
    const record = this.#state.providers.find(record => record.id === id);
    if (!record) throw new ModelConfigurationError(404, "供应商不存在，请刷新列表。");
    return record;
  }
  async #key(record: ProviderRecord): Promise<string | undefined> {
    if (!record.secretRef) return undefined;
    const key = await this.#credentials.read(record.secretRef);
    if (!key) throw new Error("Provider credential is missing.");
    return key;
  }
  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = this.#pending.then(action);
    this.#pending = next.catch(() => undefined);
    return next;
  }
  async #resolve(parsed: ProviderTestInput, id?: string, maxTokensField: ProviderInput["maxTokensField"] = parsed.protocol === "deepseek" ? "max_tokens" : "both") {
    const previous = id ? this.#record(id) : undefined;
    if (previous?.secretRef && parsed.apiKey === undefined && (parsed.baseUrl !== previous.baseUrl || parsed.protocol !== previous.protocol)) {
      throw new ModelConfigurationError(400, "更换 API 地址或供应商类型时请更换或移除已保存的密钥。");
    }
    const apiKey = parsed.apiKey === undefined && previous ? await this.#key(previous) : parsed.apiKey || undefined;
    if (parsed.protocol === "deepseek" && !apiKey) throw new ModelConfigurationError(400, "DeepSeek 需要 API 密钥，请填写后重试。");
    const provider = this.#registry.create({ id: id ?? randomUUID(), protocol: parsed.protocol, baseUrl: parsed.baseUrl, settings: { maxTokensField }, ...(apiKey ? { apiKey } : {}) });
    return { previous, apiKey, provider };
  }
  saveProvider(input: ProviderInput, id?: string): Promise<ProviderDetails> {
    return this.#serialize(async () => {
      const parsed = ProviderInputSchema.parse(input);
      if (parsed.protocol === "deepseek" && parsed.maxTokensField !== "max_tokens") throw new ModelConfigurationError(400, "DeepSeek 输出上限固定使用 max_tokens。");
      if (parsed.protocol === "deepseek" && this.#state.policies.some(policy => policy.providerId === id
        && !DeepSeekModelParametersSchema.safeParse(policy.parameters).success)) {
        throw new ModelConfigurationError(409, "供应商仍被不兼容 DeepSeek 参数的策略引用，请先修改相关策略，或新建供应商。");
      }
      const { previous, apiKey, provider } = await this.#resolve(parsed, id, parsed.maxTokensField);
      const { apiKey: _key, ...fields } = parsed;
      const secretRef = parsed.apiKey === undefined ? previous?.secretRef : apiKey ? `provider-${randomUUID()}` : undefined;
      const record: ProviderRecord = { ...fields, id: provider.id, ...(secretRef ? { secretRef } : {}) };
      const newSecret = secretRef && secretRef !== previous?.secretRef;
      if (newSecret && apiKey) await this.#credentials.write(secretRef, apiKey);
      try {
        await this.#store.save({ ...this.#state, providers: this.#state.providers.filter(item => item.id !== record.id).concat(record) });
      } catch (error) {
        if (newSecret) await this.#credentials.remove(secretRef);
        throw error;
      }
      this.#state.providers = this.#state.providers.filter(item => item.id !== record.id).concat(record); this.#registry.set(provider);
      if (previous?.secretRef && previous.secretRef !== secretRef) await this.#cleanup(previous.secretRef);
      return this.list().find(item => item.id === record.id)!;
    });
  }
  removeProvider(id: string): Promise<void> {
    return this.#serialize(async () => {
      const record = this.#record(id);
      if (this.#state.policies.some(policy => policy.providerId === id)) throw new ModelConfigurationError(409, "供应商仍被模型策略引用，请先修改或删除相关策略。");
      const next = { ...this.#state, providers: this.#state.providers.filter(item => item.id !== id) };
      await this.#store.save(next);
      this.#state = next; this.#registry.remove(id);
      if (record.secretRef) await this.#cleanup(record.secretRef);
    });
  }
  async #cleanup(name: string): Promise<void> {
    // The configuration is already committed. Cleanup failure must not report a
    // successful edit as failed, or restore a credential to an active connection.
    try { await this.#credentials.remove(name); }
    catch { console.warn("Unused provider credential could not be removed; check secrets directory permissions."); }
  }
  async testProvider(input: ProviderTestInput, id?: string) {
    const { provider } = await this.#resolve(ProviderTestInputSchema.parse(input), id);
    return provider.listModels({ timeoutMs: 10_000 });
  }
  async models(id: string, signal?: AbortSignal) {
    this.#record(id);
    return this.#registry.get(id).listModels({ timeoutMs: 10_000, ...(signal ? { signal } : {}) });
  }
  savePolicy(input: ModelPolicyInput, id?: string): Promise<ModelPolicy> {
    return this.#serialize(async () => {
      const parsed = ModelPolicyInputSchema.parse(input);
      if (id && !this.#state.policies.some(policy => policy.id === id)) throw new ModelConfigurationError(404, "模型策略不存在。");
      if (this.#record(parsed.providerId).protocol === "deepseek") {
        const parameters = DeepSeekModelParametersSchema.safeParse(parsed.parameters);
        if (!parameters.success) throw new ModelConfigurationError(400, parameters.error.issues[0]?.message ?? "无效的 DeepSeek 参数。");
      }
      const models = await this.models(parsed.providerId);
      if (!models.some(model => model.id === parsed.model)) throw new ModelConfigurationError(400, "所选模型已不在供应商列表中，请刷新后重新选择。");
      const policy = { ...parsed, id: id ?? randomUUID() };
      const next = { ...this.#state, policies: this.#state.policies.filter(item => item.id !== policy.id).concat(policy) };
      await this.#store.save(next); this.#state = next;
      return structuredClone(policy);
    });
  }
  removePolicy(id: string): Promise<void> {
    return this.#serialize(async () => {
      if (!this.#state.policies.some(policy => policy.id === id)) throw new ModelConfigurationError(404, "模型策略不存在。");
      if (this.#state.usages.some(usage => usage.usage === "default" && usage.primaryPolicyId === id)) throw new ModelConfigurationError(409, "策略仍被主策略引用，请先更换或清除主策略。");
      if (this.#state.usages.some(usage => usage.primaryPolicyId === id)) throw new ModelConfigurationError(409, "策略仍被功能使用，请先更换或清除该功能的首选策略。");
      const next = { ...this.#state, policies: this.#state.policies.filter(policy => policy.id !== id) };
      await this.#store.save(next); this.#state = next;
    });
  }
  setUsage(usage: ModelUsage, input: ModelUsageInput): Promise<void> {
    return this.#serialize(async () => {
      const parsed = ModelUsageInputSchema.parse(input);
      ModelUsageSchema.parse(usage);
      if (parsed.primaryPolicyId && !this.#state.policies.some(policy => policy.id === parsed.primaryPolicyId)) throw new ModelConfigurationError(400, "首选策略不存在，请重新选择。");
      const next = { ...this.#state, usages: this.#state.usages.filter(item => item.usage !== usage).concat({ usage, ...parsed }) };
      await this.#store.save(next); this.#state = next;
    });
  }
  effectivePolicy(usage: ModelUsage): ModelPolicy | undefined {
    const id = this.#state.usages.find(item => item.usage === usage)?.primaryPolicyId
      ?? this.#state.usages.find(item => item.usage === "default")?.primaryPolicyId;
    const policy = this.#state.policies.find(item => item.id === id);
    return policy ? structuredClone(policy) : undefined;
  }
  resolve(usage: ModelUsage): ResolvedModel {
    const policy = this.effectivePolicy(usage);
    if (!policy) throw new ModelConfigurationError(400, "请先在“设置 → 模型服务 → 功能使用”配置主策略或该功能的首选策略。");
    const provider = this.#record(policy.providerId);
    return { provider: this.#registry.get(provider.id), policy: { ...policy, providerName: provider.name, maxTokensField: provider.maxTokensField } };
  }
}
