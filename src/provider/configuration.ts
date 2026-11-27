import { createPrivateKey, randomUUID } from "node:crypto";
import { z } from "zod";
import { ChatModelParametersSchema, ChatProviderDetailsSchema, DeepSeekModelParametersSchema, ProviderInputSchema, ProviderTestInputSchema, ModelPolicyInputSchema, ModelPolicySchema, ModelUsageSchema, ModelUsageDetailsSchema, ModelUsageInputSchema, vertexModelParametersSchema, VertexProjectIdSchema, VertexProviderDetailsSchema, type ModelSettings, type ModelPolicyInput, type ModelPolicy, type ModelUsage, type ModelUsageInput, type ProviderDetails, type ProviderInput, type ProviderTestInput } from "../api/contracts.ts";
import type { LlmProvider, ModelResolver, ProviderConfig, ResolvedModel, VertexServiceAccount } from "./contracts.ts";
import type { ProviderRegistry } from "./registry.ts";

const secretRefSchema = z.string().regex(/^provider-[a-f0-9-]{36}$/);
const ChatProviderRecordSchema = ChatProviderDetailsSchema.omit({ hasApiKey: true }).extend({
  secretRef: secretRefSchema.optional(),
});
const VertexProviderRecordSchema = VertexProviderDetailsSchema.omit({ hasServiceAccountJson: true }).extend({
  secretRef: secretRefSchema,
});
export const ProviderRecordSchema = z.discriminatedUnion("protocol", [ChatProviderRecordSchema, VertexProviderRecordSchema]);
export type ProviderRecord = z.infer<typeof ProviderRecordSchema>;
type ChatConnection = Omit<z.infer<typeof ChatProviderRecordSchema>, "name">;
type VertexConnection = Omit<z.infer<typeof VertexProviderRecordSchema>, "name">;
type PreparedProvider = { provider: LlmProvider; connection: ChatConnection | VertexConnection; newSecret?: string };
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
  readJson(name: string): Promise<string | undefined>;
  writeJson(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}
export class ModelConfigurationError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const vertexKeySchema = z.object({
  type: z.literal("service_account"),
  project_id: VertexProjectIdSchema,
  client_email: z.email(),
  private_key: z.string().min(1),
  private_key_id: z.string().min(1).max(256).optional(),
});

function vertexServiceAccount(value: string): VertexServiceAccount {
  let json: unknown;
  try {
    if (!value.isWellFormed() || value.length > 65_536) throw new Error("Invalid credential text.");
    json = JSON.parse(value);
  } catch {
    throw new ModelConfigurationError(400, "服务账号 JSON 格式不正确。");
  }
  const parsed = vertexKeySchema.safeParse(json);
  if (!parsed.success) throw new ModelConfigurationError(400, "需要 service_account 类型的 JSON，并填写有效的 project_id、client_email 和 private_key。");
  try {
    if (createPrivateKey(parsed.data.private_key).asymmetricKeyType !== "rsa") throw new Error("Expected an RSA key.");
  } catch {
    throw new ModelConfigurationError(400, "服务账号 JSON 的 private_key 必须是可解析的 RSA 私钥。");
  }
  return {
    projectId: parsed.data.project_id, clientEmail: parsed.data.client_email,
    privateKey: parsed.data.private_key, privateKeyId: parsed.data.private_key_id,
  };
}

function vertexConfig(id: string, location: string, serviceAccount: VertexServiceAccount): ProviderConfig {
  return { id, protocol: "google-vertex", baseUrl: "https://aiplatform.googleapis.com", settings: { location }, serviceAccount };
}

function chatConfig({ id, protocol, baseUrl, maxTokensField }: ChatConnection, apiKey?: string): ProviderConfig {
  return { id, protocol, baseUrl, apiKey, settings: { maxTokensField } };
}

function details(record: ProviderRecord): ProviderDetails {
  if (record.protocol === "google-vertex") {
    const { secretRef, ...publicRecord } = record;
    return { ...publicRecord, hasServiceAccountJson: true };
  }
  const { secretRef, ...publicRecord } = record;
  return { ...publicRecord, hasApiKey: !!secretRef };
}

function parameterError(protocol: ProviderRecord["protocol"], policy: ModelPolicyInput): string | undefined {
  const schema = protocol === "deepseek" ? DeepSeekModelParametersSchema
    : protocol === "google-vertex" ? vertexModelParametersSchema(policy.model) : ChatModelParametersSchema;
  const parsed = schema.safeParse(policy.parameters);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "模型参数不适用于此供应商。";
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
    for (const policy of state.policies) {
      const provider = state.providers.find(record => record.id === policy.providerId);
      if (provider && parameterError(provider.protocol, policy)) throw new Error("Invalid saved model parameters.");
    }
    for (const record of state.providers) {
      const credential = await this.#credential(record);
      if (record.protocol === "google-vertex") {
        const account = vertexServiceAccount(credential ?? "");
        if (account.projectId !== record.projectId) throw new Error("Vertex service account project does not match saved configuration.");
        this.#registry.add(vertexConfig(record.id, record.location, account));
      } else this.#registry.add(chatConfig(record, credential));
    }
    this.#state = state;
  }
  settings(): ModelSettings {
    return { providers: this.list(), policies: structuredClone(this.#state.policies), usages: structuredClone(this.#state.usages) };
  }
  list(): ProviderDetails[] {
    return this.#state.providers.map(details);
  }
  #record(id: string): ProviderRecord {
    const record = this.#state.providers.find(record => record.id === id);
    if (!record) throw new ModelConfigurationError(404, "供应商不存在，请刷新列表。");
    return record;
  }
  async #credential(record: ProviderRecord): Promise<string | undefined> {
    if (!record.secretRef) return undefined;
    const value = record.protocol === "google-vertex" ? await this.#credentials.readJson(record.secretRef)
      : await this.#credentials.read(record.secretRef);
    if (!value) throw new Error("Provider credential is missing.");
    return value;
  }
  #serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = this.#pending.then(action);
    this.#pending = next.catch(() => undefined);
    return next;
  }
  async #prepare(parsed: ProviderInput | ProviderTestInput, previous?: ProviderRecord): Promise<PreparedProvider> {
    const id = previous?.id ?? randomUUID();
    if (parsed.protocol === "google-vertex") {
      const raw = parsed.serviceAccountJson ?? (previous?.protocol === "google-vertex" ? await this.#credential(previous) : undefined);
      if (raw === undefined) throw new ModelConfigurationError(400, "Vertex AI 需要服务账号 JSON，请粘贴后重试。");
      const account = vertexServiceAccount(raw);
      const secretRef = parsed.serviceAccountJson === undefined && previous?.protocol === "google-vertex"
        ? previous.secretRef : `provider-${randomUUID()}`;
      return {
        connection: { id, protocol: parsed.protocol, location: parsed.location, projectId: account.projectId, secretRef },
        provider: this.#registry.create(vertexConfig(id, parsed.location, account)),
        newSecret: parsed.serviceAccountJson,
      };
    }
    if (previous?.secretRef && parsed.apiKey === undefined
      && (previous.protocol !== parsed.protocol || previous.baseUrl !== parsed.baseUrl)) {
      throw new ModelConfigurationError(400, "更换 API 地址或供应商类型时请更换或移除已保存的密钥。");
    }
    const apiKey = parsed.apiKey === undefined && previous ? await this.#credential(previous) : parsed.apiKey || undefined;
    if (parsed.protocol === "deepseek" && !apiKey) throw new ModelConfigurationError(400, "DeepSeek 需要 API 密钥，请填写后重试。");
    const maxTokensField = "maxTokensField" in parsed ? parsed.maxTokensField : parsed.protocol === "deepseek" ? "max_tokens" : "both";
    const secretRef = parsed.apiKey === undefined ? previous?.secretRef : apiKey ? `provider-${randomUUID()}` : undefined;
    const connection: ChatConnection = { id, protocol: parsed.protocol, baseUrl: parsed.baseUrl, maxTokensField, secretRef };
    return { connection, provider: this.#registry.create(chatConfig(connection, apiKey)), newSecret: parsed.apiKey || undefined };
  }
  saveProvider(input: ProviderInput, id?: string): Promise<ProviderDetails> {
    return this.#serialize(async () => {
      const parsed = ProviderInputSchema.parse(input);
      const previous = id ? this.#record(id) : undefined;
      if (previous && previous.protocol !== parsed.protocol && this.#state.policies.some(policy => policy.providerId === previous.id)) {
        throw new ModelConfigurationError(409, "供应商仍被模型策略引用，无法更改类型。请新建供应商，再到相关策略中切换。");
      }
      if (parsed.protocol === "deepseek" && parsed.maxTokensField !== "max_tokens") throw new ModelConfigurationError(400, "DeepSeek 输出上限固定使用 max_tokens。");
      const { provider, connection, newSecret } = await this.#prepare(parsed, previous);
      const record: ProviderRecord = { ...connection, name: parsed.name };
      const secretRef = record.secretRef;
      const newRef = newSecret === undefined ? undefined : secretRef;
      if (newRef && newSecret !== undefined) {
        if (record.protocol === "google-vertex") await this.#credentials.writeJson(newRef, newSecret);
        else await this.#credentials.write(newRef, newSecret);
      }
      const next = { ...this.#state, providers: this.#state.providers.filter(item => item.id !== record.id).concat(record) };
      try {
        await this.#store.save(next);
      } catch (error) {
        if (newRef) await this.#cleanup(newRef);
        throw error;
      }
      this.#state = next; this.#registry.set(provider);
      if (previous?.secretRef && previous.secretRef !== secretRef) await this.#cleanup(previous.secretRef);
      return details(record);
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
    const { provider } = await this.#serialize(() => this.#prepare(ProviderTestInputSchema.parse(input), id ? this.#record(id) : undefined));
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
      const error = parameterError(this.#record(parsed.providerId).protocol, parsed);
      if (error) throw new ModelConfigurationError(400, error);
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
    return { provider: this.#registry.get(provider.id), policy: {
      ...policy, providerName: provider.name, ...(provider.protocol !== "google-vertex" && { maxTokensField: provider.maxTokensField }),
    } };
  }
}
