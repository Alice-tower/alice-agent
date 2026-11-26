import { ModelConfiguration, ProviderRegistry, emptyModelConfiguration, type ModelConfigurationStore, type ProviderCredentials } from "../../src/provider/index.ts";

export async function memoryModelConfiguration(registry = new ProviderRegistry()) {
  let state = emptyModelConfiguration();
  const store: ModelConfigurationStore = { load: async () => structuredClone(state), save: async next => { state = structuredClone(next); } };
  const keys = new Map<string, string>();
  const read = async (name: string) => keys.get(name);
  const write = async (name: string, value: string) => { keys.set(name, value); };
  const credentials: ProviderCredentials = { read, write, readJson: read, writeJson: write, remove: async name => { keys.delete(name); } };
  const models = new ModelConfiguration(registry, store, credentials); await models.initialize();
  return { models, store, credentials, keys };
}
export async function configureChat(models: ModelConfiguration) {
  const provider = await models.saveProvider({ name: "Test provider", protocol: "openai-chat", baseUrl: "http://127.0.0.1/mock", maxTokensField: "max_tokens" });
  const policy = await models.savePolicy({ name: "Test policy", providerId: provider.id, model: "test-model", parameters: {} });
  await models.setUsage("chat", { primaryPolicyId: policy.id });
  return { provider, policy };
}
