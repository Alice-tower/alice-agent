import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emptyModelConfiguration, ModelConfiguration, ModelConfigurationError, ProviderRegistry, type CompletionRequest, type ModelConfigurationStore, type ProviderCredentials } from "../../src/provider/index.ts";
import { FileModelConfigurationStore, openSqliteStorage } from "../../src/storage/index.ts";
import { LocalSecretStore } from "../../src/secrets/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { createPiRuntime, type RuntimeTool } from "../../src/runtime/index.ts";
import { createBackendTimeTool } from "../../src/tools/index.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { API_VERSION, CLIENT_SESSION_HEADER, ProviderDetailsSchema, type ProviderInput, type ProviderTestInput } from "../../src/api/contracts.ts";
import { fixture as modelServer, chunk, sse } from "../provider/fixture.ts";
import { mockContext } from "./context-fixture.ts";

const token = "provider-settings-test-access-token";
type ChatInput = Extract<ProviderInput, { protocol: "openai-chat" | "deepseek" }>;
type ChatTestInput = Extract<ProviderTestInput, { protocol: "openai-chat" | "deepseek" }>;
const input = (baseUrl = "https://example.test/v1"): ChatInput => ({ name: "My provider", protocol: "openai-chat", baseUrl, maxTokensField: "max_completion_tokens" });
const testInput = (baseUrl: string): ChatTestInput => ({ protocol: "openai-chat", baseUrl });
async function fixture(t: TestContext, tools: RuntimeTool[] = [], registry = new ProviderRegistry()) {
  const directory = resolve("tmp/provider-settings", randomUUID());
  await mkdir(directory, { recursive: true });
  const credentials = new LocalSecretStore(resolve(directory, "secrets")); await credentials.initialize();
  const metadata = new FileModelConfigurationStore(resolve(directory, "model-settings.json"));
  const configuration = new ModelConfiguration(registry, metadata, credentials); await configuration.initialize();
  const storage = openSqliteStorage(":memory:");
  const context = await mockContext(storage.contextCatalog, tools);
  const runtime = createPiRuntime();
  const service = new RunService({ store: storage.chat, models: configuration, runtime, context });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models: configuration, runtime, context });
  const server = createBackendServer({ token, service, persistentChat, models: configuration, context });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new BackendClient({ baseUrl, token });
  const connected = await client.connect();
  assert.equal(connected.status, "connected");
  if (connected.status !== "connected") throw new Error("Expected connection");
  const request = (path: string, method = "GET", body?: unknown, key = token) => fetch(`${baseUrl}/api/v${API_VERSION}${path}`, {
    method, headers: { Authorization: `Bearer ${key}`, [CLIENT_SESSION_HEADER]: connected.credential, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  t.after(async () => { await client.close(); await Promise.all([service.stop(), persistentChat.stop()]); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); storage.close(); });
  return { client, configuration, registry, credentials, metadata, directory, request, service };
}

test("provider CRUD persists metadata and write-only credentials; restored providers can chat through the same adapter", async t => {
  const gate = Promise.withResolvers<void>();
  t.after(() => { gate.resolve(); });
  const remote = await modelServer(t, async (request, response) => {
    assert.equal(request.headers.authorization, "Bearer remote-key");
    if (request.path.endsWith("/models")) response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
    else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify(chunk({ content: "custom provider response" }))}\n\n`);
      await gate.promise;
      response.end(`data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`);
    }
  });
  const api = await fixture(t);
  assert.deepEqual(await api.client.providers(), []);
  assert.deepEqual((await api.client.info()).chatPolicy, null);
  const provider = await api.client.saveProvider({ ...input(remote.baseUrl), maxTokensField: "both", apiKey: "remote-key" });
  assert.ok(provider.protocol === "openai-chat");
  assert.equal(provider.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(provider), /remote-key|secretRef/);
  assert.doesNotMatch(await readFile(api.metadata.path, "utf8"), /remote-key/);
  const parameters = { maxOutputTokens: 37, thinkingEnabled: true,
    reasoningEffort: "high" as const, thinkingBudgetTokens: 12, verbosity: "low" as const };
  const policy = await api.client.savePolicy({ name: "Chat policy", providerId: provider.id, model: "test-model", parameters });
  await api.client.setUsage("chat", { primaryPolicyId: policy.id });
  assert.deepEqual((await api.client.info()).chatPolicy, { id: policy.id, name: policy.name });
  assert.deepEqual(await api.client.models(provider.id), [{ id: "test-model", name: "test-model" }]);
  const registry = new ProviderRegistry();
  const restored = new ModelConfiguration(registry, api.metadata, api.credentials); await restored.initialize();
  assert.deepEqual(restored.list(), [provider]);
  const [restoredProvider] = restored.list();
  assert.ok(restoredProvider?.protocol === "openai-chat");
  assert.equal(restoredProvider.maxTokensField, "both");
  assert.deepEqual(restored.settings().policies[0]?.parameters, parameters);
  const heldConnection = registry.get(provider.id);
  assert.equal((await heldConnection.listModels())[0]?.id, "test-model");
  const conversation = await api.client.createConversation();
  const run = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "hello" });
  for (let attempt = 0; attempt < 100 && !api.service.run(run.id).content.some(part => part.type === "text" && part.text); attempt++) await delay(10);
  assert.equal(api.service.run(run.id).status, "running");
  await api.client.savePolicy({ name: "Edited policy", providerId: provider.id, model: "test-model", parameters: { maxOutputTokens: 64 } }, policy.id);
  await api.client.saveProvider({ ...input(remote.baseUrl), apiKey: "replacement-key" }, provider.id);
  await assert.rejects(() => api.client.deleteProvider(provider.id), /仍被模型策略引用/);
  await assert.rejects(() => api.client.deletePolicy(policy.id), /策略仍被功能使用/);
  await api.client.setUsage("chat", { primaryPolicyId: null });
  await api.client.deletePolicy(policy.id);
  await api.client.deleteProvider(provider.id);
  gate.resolve();
  for (let attempt = 0; attempt < 100 && api.service.run(run.id).status === "running"; attempt++) await delay(10);
  assert.equal(api.service.run(run.id).status, "completed");
  assert.deepEqual(api.service.run(run.id).content.filter(part => part.type === "text").map(part => part.text), ["custom provider response"]);
  assert.deepEqual(api.service.run(run.id).policy?.parameters, parameters);
  assert.equal(api.service.run(run.id).policy?.name, "Chat policy");
  assert.equal(api.service.run(run.id).policy?.maxTokensField, "both");
  const completion = remote.requests.find(request => request.path.endsWith("/chat/completions"));
  assert.equal(completion?.body.temperature, undefined);
  assert.equal(completion?.body.top_p, undefined);
  assert.equal(completion?.body.max_completion_tokens, 37);
  assert.equal(completion?.body.max_tokens, 37);
  assert.equal(completion?.body.reasoning_effort, "high");
  assert.equal(completion?.body.thinking_token_budget, 12);
  assert.equal(completion?.body.verbosity, "low");
  assert.deepEqual(await api.client.providers(), []);
  assert.deepEqual(await readdir(resolve(api.directory, "secrets")), []);
  assert.equal((await api.client.conversation(conversation.id)).messages.length, 2);
  assert.throws(() => api.registry.get(provider.id));
  // A run captures its connection at submission, so deleting configuration does
  // not invalidate an already acquired provider object.
  assert.equal((await heldConnection.complete({ model: "test-model", messages: [{ role: "user", content: "hello" }] })).finishReason, "stop");
});

test("DeepSeek settings survive reload and reasoning survives a real runtime tool round trip", async t => {
  let rounds = 0;
  const remote = await modelServer(t, (request, response) => {
    assert.equal(request.headers.authorization, "Bearer deepseek-test-key");
    if (request.path.endsWith("/models")) { response.end(JSON.stringify({ data: [{ id: "deepseek-flash" }] })); return; }
    if (rounds++ === 0) {
      sse(response, [chunk({ reasoning_content: "Read the clock first." }), chunk({ tool_calls: [
        { index: 0, id: "clock-1", type: "function", function: { name: "get_backend_time", arguments: "{}" } },
      ] }, "tool_calls")]);
    } else {
      const messages = request.body.messages as Record<string, unknown>[];
      assert.equal(messages.find(message => message.role === "assistant")?.reasoning_content, "Read the clock first.");
      assert.equal(messages.at(-1)?.role, "tool");
      sse(response, [chunk({ content: "DeepSeek completed." }, "stop")]);
    }
  });
  const api = await fixture(t, [createBackendTimeTool()]);
  const provider = await api.client.saveProvider({ ...input(remote.baseUrl), name: "DeepSeek", protocol: "deepseek", maxTokensField: "max_tokens", apiKey: "deepseek-test-key" });
  assert.deepEqual((await api.client.testProvider({ protocol: "deepseek", baseUrl: remote.baseUrl }, provider.id)).map(model => model.id), ["deepseek-flash"]);
  const parameters = { thinkingEnabled: true, reasoningEffort: "high" as const, maxOutputTokens: 128 };
  const policy = await api.client.savePolicy({ name: "DeepSeek reasoning", providerId: provider.id, model: "deepseek-flash", parameters });
  await api.client.setUsage("chat", { primaryPolicyId: policy.id });
  const restored = new ModelConfiguration(new ProviderRegistry(), api.metadata, api.credentials); await restored.initialize();
  assert.equal(restored.resolve("chat").provider.protocol, "deepseek");
  assert.deepEqual(restored.resolve("chat").policy.parameters, parameters);
  assert.doesNotMatch(await readFile(api.metadata.path, "utf8"), /deepseek-test-key/);
  const conversation = await api.client.createConversation();
  const run = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "Read the backend time." });
  for (let attempt = 0; attempt < 100 && api.service.run(run.id).status === "running"; attempt++) await delay(10);
  const completed = api.service.run(run.id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.turns, 2);
  assert.ok(completed.content.some(part => part.type === "tool" && part.status === "completed"));
  assert.ok(completed.content.some(part => part.type === "text" && part.text === "DeepSeek completed."));
  const calls = remote.requests.filter(call => call.path.endsWith("/chat/completions"));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.body.thinking, { type: "enabled" });
    assert.equal(call.body.reasoning_effort, "high");
    assert.equal(call.body.max_tokens, 128);
    for (const field of ["temperature", "top_p", "max_completion_tokens", "thinking_token_budget", "verbosity"]) assert.equal(call.body[field], undefined);
  }
});

test("DeepSeek rejects missing credentials and incompatible policies without writing or calling upstream", async t => {
  const remote = await modelServer(t, (_, response) => { response.end(JSON.stringify({ data: [{ id: "test-model" }] })); });
  const api = await fixture(t);
  const settings: ChatInput = { ...input(remote.baseUrl), protocol: "deepseek", maxTokensField: "max_tokens" };
  await assert.rejects(() => api.client.saveProvider(settings), /需要 API 密钥/);
  await assert.rejects(() => api.client.testProvider({ protocol: "deepseek", baseUrl: remote.baseUrl }), /需要 API 密钥/);
  assert.equal((await api.metadata.load()).providers.length, 0);
  assert.deepEqual(await readdir(resolve(api.directory, "secrets")), []);
  await assert.rejects(() => api.client.saveProvider({ ...settings, maxTokensField: "both", apiKey: "test-key" }), /max_tokens/);
  const provider = await api.client.saveProvider({ ...settings, apiKey: "test-key" });
  for (const parameters of [{ verbosity: "high" as const }, { thinkingBudgetTokens: 1024 }, { reasoningEffort: "medium" as const }]) {
    await assert.rejects(() => api.client.savePolicy({ name: "Invalid", providerId: provider.id, model: "test-model", parameters }), /DeepSeek/);
  }
  await assert.rejects(() => api.client.savePolicy({ name: "Invalid", providerId: provider.id, model: "test-model", parameters: { vertexSafetySettings: [] } }), /仅 Google Vertex AI/);
  assert.equal(remote.requests.length, 0);
  assert.equal((await api.metadata.load()).policies.length, 0);

  const generic = await api.client.saveProvider({ ...input(remote.baseUrl), apiKey: "old-key" });
  await assert.rejects(() => api.client.testProvider({ protocol: "deepseek", baseUrl: remote.baseUrl }, generic.id), /供应商类型/);
  assert.equal(remote.requests.length, 0, "changing type cannot silently reuse an existing credential");
});

test("provider type is locked until all referencing policies are moved or removed", async t => {
  const remote = await modelServer(t, (_, response) => { response.end(JSON.stringify({ data: [{ id: "test-model" }] })); });
  const api = await fixture(t);
  const original = await api.client.saveProvider({ ...input(remote.baseUrl), apiKey: "old-key" });
  const replacement: ChatInput = {
    ...input(remote.baseUrl), name: "DeepSeek", protocol: "deepseek", maxTokensField: "max_tokens", apiKey: "new-key",
  };
  const policyInput = { name: "Default policy", providerId: original.id, model: "test-model", parameters: {} };
  const policy = await api.client.savePolicy(policyInput);
  const unused = await api.client.savePolicy({ ...policyInput, name: "Unused policy" });
  await api.client.setUsage("default", { primaryPolicyId: policy.id });

  const before = await api.metadata.load();
  const secretDirectory = resolve(api.directory, "secrets");
  const secretFiles = await readdir(secretDirectory);
  const originalConnection = api.registry.get(original.id);
  const requestCount = remote.requests.length;
  const changeType = () => api.request(`/providers/${original.id}`, "PUT", replacement);
  const blocked = await changeType();
  assert.equal(blocked.status, 409);
  assert.match(await blocked.text(), /供应商仍被模型策略引用/);
  assert.deepEqual(await api.metadata.load(), before);
  assert.deepEqual(await readdir(secretDirectory), secretFiles);
  assert.equal(remote.requests.length, requestCount);
  assert.equal(api.configuration.resolve("chat").provider, originalConnection);
  assert.deepEqual(await api.client.models(original.id), [{ id: "test-model", name: "test-model" }]);
  assert.equal(remote.requests.at(-1)?.headers.authorization, "Bearer old-key");

  const target = await api.client.saveProvider(replacement);
  await api.client.savePolicy({ ...policyInput, providerId: target.id }, policy.id);
  assert.deepEqual((await api.client.info()).mainPolicy, { id: policy.id, name: policy.name });
  assert.equal(api.configuration.resolve("chat").provider.id, target.id);
  assert.equal((await changeType()).status, 409, "an unassigned policy also locks its provider type");
  await api.client.deletePolicy(unused.id);
  const converted = await api.client.saveProvider(replacement, original.id);
  assert.equal(converted.id, original.id);
  assert.equal(converted.protocol, "deepseek");
});

test("test-and-discover never saves drafts; key edits retain, replace and clear without forwarding to a new address", async t => {
  const remote = await modelServer(t, (request, response) => {
    response.end(JSON.stringify({ data: [{ id: "one" }, { id: "two" }] }));
  });
  const other = await modelServer(t, (_request, response) => { response.end(JSON.stringify({ data: [] })); });
  const api = await fixture(t);
  const draft = { ...input(remote.baseUrl), apiKey: "first-key" };
  assert.deepEqual((await api.client.testProvider({ ...testInput(remote.baseUrl), apiKey: "first-key" })).map(model => model.id), ["one", "two"]);
  assert.deepEqual(await api.client.providers(), []);
  assert.deepEqual(await readdir(resolve(api.directory, "secrets")), []);
  const saved = await api.client.saveProvider(draft);
  const kept = await api.client.saveProvider({ ...input(remote.baseUrl), name: "Renamed" }, saved.id);
  assert.ok(kept.protocol === "openai-chat");
  assert.equal(kept.hasApiKey, true);
  await api.client.testProvider(testInput(remote.baseUrl), saved.id);
  assert.equal(remote.requests.at(-1)?.headers.authorization, "Bearer first-key");
  await assert.rejects(() => api.client.testProvider(testInput(other.baseUrl), saved.id), /更换 API 地址/);
  await assert.rejects(() => api.client.saveProvider(input(other.baseUrl), saved.id), /更换 API 地址/);
  assert.equal(other.requests.length, 0);
  await api.client.saveProvider({ ...input(remote.baseUrl), apiKey: "second-key" }, saved.id);
  assert.equal((await readdir(resolve(api.directory, "secrets"))).length, 1);
  await api.client.testProvider(testInput(remote.baseUrl), saved.id);
  assert.equal(remote.requests.at(-1)?.headers.authorization, "Bearer second-key");
  await api.client.saveProvider({ ...input(other.baseUrl), apiKey: "" }, saved.id);
  await api.client.testProvider(testInput(other.baseUrl), saved.id);
  assert.equal(other.requests.at(-1)?.headers.authorization, undefined);
  assert.deepEqual(await readdir(resolve(api.directory, "secrets")), []);
});

test("Vertex persists service account JSON and applies the saved model strategy to runs", async t => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const account = {
    type: "service_account", project_id: "vertex-test-project",
    client_email: "fixture@vertex-test-project.iam.gserviceaccount.com", private_key: privateKey,
    private_key_id: "fixture-first-version", token_uri: "https://oauth2.googleapis.com/token",
    extra: { note: "fixture-extra-field" },
  };
  const originalJson = "\r\n" + JSON.stringify(account, null, 2).replaceAll("\n", "\r\n") + "\r\n";
  const replacementJson = JSON.stringify({ ...account, project_id: "new-vertex-project", private_key_id: "fixture-second-version" }, null, 2);
  const models = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
  ];
  const discoveries: { projectId: string; location: unknown; keyId?: string }[] = [];
  const completions: CompletionRequest[] = [];
  const registry = () => new ProviderRegistry([{
    protocol: "google-vertex",
    create({ id, protocol, settings, serviceAccount }) {
      assert.ok(serviceAccount);
      assert.deepEqual(Object.keys(serviceAccount).sort(), ["clientEmail", "privateKey", "privateKeyId", "projectId"]);
      return {
        id, protocol,
        listModels: async () => {
          discoveries.push({ projectId: serviceAccount.projectId, location: settings?.location, keyId: serviceAccount.privateKeyId });
          return models;
        },
        complete: async () => { throw new Error("Unexpected model invocation"); },
        stream: async function* (request) {
          completions.push(request);
          yield { type: "done", result: {
            providerId: id, model: request.model, finishReason: "stop",
            message: { role: "assistant", content: [{ type: "text", text: "Fixture reply." }] },
          } };
        },
      };
    },
  }]);
  const api = await fixture(t, [], registry());
  t.after(() => rm(api.directory, { recursive: true, force: true }));
  const secretDirectory = resolve(api.directory, "secrets");
  const draft = { protocol: "google-vertex" as const, location: "global" };
  const providerInput = { ...draft, name: "Vertex fixture" };
  const invalidCredentials = [
    undefined, "{", "[]", JSON.stringify({ ...account, type: "external_account" }),
    JSON.stringify({ ...account, project_id: undefined }), JSON.stringify({ ...account, client_email: "invalid" }),
    JSON.stringify({ ...account, private_key: undefined }), JSON.stringify({ ...account, private_key: "not-a-private-key" }),
  ];
  for (const serviceAccountJson of invalidCredentials) {
    assert.equal((await api.request("/providers", "POST", { ...providerInput, serviceAccountJson })).status, 400);
    assert.equal((await api.request("/providers/test", "POST", { ...draft, serviceAccountJson })).status, 400);
  }
  assert.equal((await api.request("/providers", "POST", {
    ...providerInput, location: "https://invalid.example", serviceAccountJson: originalJson,
  })).status, 400);
  assert.deepEqual(discoveries, []);

  assert.deepEqual(await api.client.testProvider({ ...draft, serviceAccountJson: originalJson }), models);
  assert.deepEqual(await api.client.providers(), []);
  assert.deepEqual(await readdir(secretDirectory), []);
  assert.deepEqual(discoveries, [{ projectId: account.project_id, location: "global", keyId: account.private_key_id }]);

  const response = await api.request("/providers", "POST", { ...providerInput, serviceAccountJson: originalJson });
  assert.equal(response.status, 201);
  const saved = ProviderDetailsSchema.parse(await response.json());
  assert.ok(saved.protocol === "google-vertex");
  assert.deepEqual(saved, { ...providerInput, id: saved.id, projectId: account.project_id, hasServiceAccountJson: true });
  assert.equal(discoveries.length, 1, "saving performs only local validation");
  const [oldRef] = await readdir(secretDirectory);
  assert.ok(oldRef);
  const oldCredential = resolve(secretDirectory, oldRef);
  assert.equal((await readFile(oldCredential, "utf8")) === originalJson, true);
  if (process.platform !== "win32") assert.equal((await stat(oldCredential)).mode & 0o777, 0o600);
  const privateFields = /PRIVATE KEY|private_key|fixture-extra-field|serviceAccountJson/;
  assert.equal(privateFields.test(await readFile(api.metadata.path, "utf8")), false);
  for (const route of ["/providers", "/model-settings"]) {
    const publicResponse = await (await api.request(route)).text();
    assert.equal(privateFields.test(publicResponse), false);
    assert.equal(publicResponse.includes(oldRef), false);
  }

  const edited = { ...providerInput, name: "Vertex regional", location: "us-central1" };
  await api.client.saveProvider(edited, saved.id);
  assert.deepEqual(await readdir(secretDirectory), [oldRef]);
  const reloaded = new ModelConfiguration(registry(), api.metadata, api.credentials);
  await reloaded.initialize();
  assert.deepEqual(reloaded.list(), [{ ...saved, ...edited }]);
  assert.deepEqual(await reloaded.testProvider({ ...draft, location: edited.location }, saved.id), models);
  assert.deepEqual(await api.client.models(saved.id), models);
  assert.deepEqual(discoveries.at(-1), { projectId: account.project_id, location: edited.location, keyId: account.private_key_id });
  const parameters = { maxOutputTokens: 128, reasoningEffort: "xhigh" as const };
  const policyInput = { name: "Vertex strategy", providerId: saved.id, model: models[0]!.id, parameters };
  await assert.rejects(() => api.client.savePolicy({ ...policyInput, parameters: { thinkingEnabled: true } }), /Vertex AI/);
  await assert.rejects(() => api.client.savePolicy({ ...policyInput, model: models[1]!.id }), /思考强度可选 low、medium、high/);
  const policy = await api.client.savePolicy(policyInput);
  assert.deepEqual(policy.parameters, parameters);
  const filter = { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH", method: "PROBABILITY" } as const;
  for (const vertexSafetySettings of [
    [filter, filter], [{ ...filter, category: "unknown" }],
    [{ ...filter, threshold: "DEFAULT" }], [{ ...filter, method: "unknown" }],
  ]) {
    const response = await api.request(`/model-policies/${policy.id}`, "PUT", {
      ...policyInput, parameters: { ...parameters, vertexSafetySettings },
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual((await api.client.modelSettings()).policies.find(item => item.id === policy.id)?.parameters, parameters);
  const explicitParameters = { ...parameters, includeThoughts: false, vertexSafetySettings: [filter] };
  const updatedPolicy = await api.client.savePolicy({ ...policyInput, parameters: explicitParameters }, policy.id);
  assert.deepEqual(updatedPolicy.parameters, explicitParameters);
  await api.client.setUsage("default", { primaryPolicyId: policy.id });
  const restoredPolicy = new ModelConfiguration(registry(), api.metadata, api.credentials);
  await restoredPolicy.initialize();
  assert.deepEqual(restoredPolicy.resolve("chat").policy.parameters, explicitParameters);
  assert.equal(restoredPolicy.resolve("chat").policy.maxTokensField, undefined);
  const conversation = await api.client.createConversation();
  const submitted = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "Hello." });
  await api.client.follow({ scope: "conversation", id: submitted.id }, AbortSignal.timeout(3_000), () => {});
  const run = api.service.run(submitted.id);
  assert.equal(run.status, "completed");
  assert.deepEqual(run.policy?.parameters, explicitParameters);
  assert.equal(completions.length, 1);
  assert.deepEqual(completions[0]?.vertexSafetySettings, [filter]);

  const liveConnection = api.registry.get(saved.id);
  const savedMetadata = await readFile(api.metadata.path, "utf8");
  const commit = api.metadata.save.bind(api.metadata);
  api.metadata.save = async () => { throw new Error("fixture metadata write failure"); };
  try {
    assert.equal((await api.request(`/providers/${saved.id}`, "PUT", { ...edited, serviceAccountJson: replacementJson })).status, 500);
  } finally { api.metadata.save = commit; }
  assert.equal(api.registry.get(saved.id), liveConnection);
  assert.equal(await readFile(api.metadata.path, "utf8"), savedMetadata);
  assert.deepEqual(await readdir(secretDirectory), [oldRef]);
  assert.equal((await readFile(oldCredential, "utf8")) === originalJson, true);

  const replaced = await api.client.saveProvider({ ...edited, serviceAccountJson: replacementJson }, saved.id);
  assert.deepEqual(replaced, { ...saved, ...edited, projectId: "new-vertex-project" });
  const [newRef, extra] = await readdir(secretDirectory);
  assert.ok(newRef && newRef !== oldRef && extra === undefined);
  assert.equal((await readFile(resolve(secretDirectory, newRef), "utf8")) === replacementJson, true);
  await api.client.testProvider({ ...draft, location: edited.location }, saved.id);
  assert.deepEqual(discoveries.at(-1), { projectId: "new-vertex-project", location: edited.location, keyId: "fixture-second-version" });
});

test("management endpoints authenticate and validate before writing or making upstream requests", async t => {
  const api = await fixture(t);
  for (const [path, method] of [["/providers", "GET"], ["/providers", "POST"], ["/providers/test", "POST"], [`/providers/${randomUUID()}`, "DELETE"]]) {
    assert.equal((await api.request(path!, method, method === "GET" ? undefined : input(), "invalid-token")).status, 401);
  }
  const badInputs = [
    { ...input(), protocol: "anthropic" }, { ...input(), name: " " }, { ...input(), apiKey: "private\nsecret" },
    { ...input(), baseUrl: "invalid-url" },
    { ...input(), baseUrl: "file:///etc/passwd" }, { ...input(), baseUrl: "https://user:key@example.test/v1" },
    { ...input(), baseUrl: "https://example.test/v1?key=secret" }, { ...input(), surprise: true },
  ];
  for (const invalid of badInputs) assert.equal((await api.request("/providers", "POST", invalid)).status, 400);
  const badTestInputs = [
    testInput("invalid-url"),
    { ...testInput("file:///etc/passwd") }, { ...testInput("https://user:key@example.test/v1") },
    { ...testInput("https://example.test/v1?key=secret") }, { ...testInput("https://example.test/v1"), apiKey: "private\nsecret" },
    { ...testInput("https://example.test/v1"), protocol: "other" },
  ];
  for (const invalid of badTestInputs) assert.equal((await api.request("/providers/test", "POST", invalid)).status, 400);
  assert.equal((await api.request(`/providers/${randomUUID()}`, "PUT", input())).status, 404);
  assert.equal((await api.request(`/providers/${randomUUID()}`, "DELETE")).status, 404);
  const results = await Promise.all([api.client.saveProvider(input()), api.client.saveProvider({ ...input(), name: "Second" })]);
  assert.equal(new Set(results.map(item => item.id)).size, 2);
  assert.equal((await api.metadata.load()).providers.length, 2);
  assert.equal(ProviderDetailsSchema.safeParse({ ...results[0], protocol: "other" }).success, false);
});

test("failed metadata or credential writes leave the live registry and previous credentials intact", async () => {
  const records: ModelConfigurationStore = { load: async () => emptyModelConfiguration(), save: async () => { throw new Error("disk full"); } };
  const values = new Map<string, string>();
  const read = async (name: string) => values.get(name);
  const write = async (name: string, value: string) => { values.set(name, value); };
  const credentials: ProviderCredentials = { read, write, readJson: read, writeJson: write, remove: async name => { values.delete(name); } };
  const registry = new ProviderRegistry();
  const configuration = new ModelConfiguration(registry, records, credentials); await configuration.initialize();
  await assert.rejects(() => configuration.saveProvider({ ...input(), apiKey: "secret" }), /disk full/);
  assert.deepEqual(registry.list(), []); assert.equal(values.size, 0);
  let persisted = emptyModelConfiguration();
  records.save = async next => { persisted = structuredClone(next); };
  const saved = await configuration.saveProvider({ ...input(), apiKey: "old-secret" });
  const previous = registry.get(saved.id);
  records.save = async () => { throw new Error("disk full"); };
  await assert.rejects(() => configuration.saveProvider({ ...input(), apiKey: "new-secret" }, saved.id), /disk full/);
  await assert.rejects(() => configuration.removeProvider(saved.id), /disk full/);
  assert.equal(registry.get(saved.id), previous); assert.deepEqual([...values.values()], ["old-secret"]);
  assert.equal(persisted.providers.length, 1);
  credentials.write = async () => { throw new Error("credential directory unavailable"); };
  await assert.rejects(() => configuration.saveProvider({ ...input(), apiKey: "new-secret" }, saved.id), /credential directory/);
  assert.equal(registry.get(saved.id), previous);
  await assert.rejects(() => configuration.removeProvider(randomUUID()), ModelConfigurationError);
});

test("invalid stored metadata or missing credentials are rejected instead of silently replacing configuration", async t => {
  const api = await fixture(t);
  const saved = await api.client.saveProvider({ ...input(), apiKey: "secret" });
  const metadata = await readFile(api.metadata.path, "utf8");
  const records = await api.metadata.load();
  await api.credentials.remove(records.providers[0]!.secretRef!);
  await assert.rejects(() => new ModelConfiguration(new ProviderRegistry(), api.metadata, api.credentials).initialize(), /credential is missing/);
  assert.equal(await readFile(api.metadata.path, "utf8"), metadata);
  await writeFile(api.metadata.path, "invalid json");
  await assert.rejects(() => api.metadata.load());
  assert.equal(await readFile(api.metadata.path, "utf8"), "invalid json");
  assert.equal(api.configuration.list()[0]?.id, saved.id);
});

test("three layers are independent, validate references, and reject unavailable fallback configuration", async t => {
  const remote = await modelServer(t, (_request, response) => { response.end(JSON.stringify({ data: [{ id: "chat-model" }, { id: "cheap-model" }] })); });
  const api = await fixture(t);
  const provider = await api.client.saveProvider(input(remote.baseUrl));
  assert.equal((await api.client.info()).chatPolicy, null);
  const policyInput = { name: "Daily", providerId: provider.id, model: "chat-model", parameters: {} };
  const chat = await api.client.savePolicy(policyInput);
  const title = await api.client.savePolicy({ ...policyInput, name: "Titles", model: "cheap-model" });
  assert.equal((await api.client.info()).chatPolicy, null, "saving a strategy must not implicitly activate it");
  const conversation = await api.client.createConversation();
  await assert.rejects(() => api.client.submit(conversation.id, { requestId: randomUUID(), text: "hello" }), /首选策略/);
  assert.equal(api.service.conversation(conversation.id).runs.length, 0);
  await api.client.setUsage("chat", { primaryPolicyId: chat.id });
  await api.client.setUsage("title", { primaryPolicyId: title.id });
  assert.equal(api.configuration.resolve("chat").policy.id, chat.id);
  assert.equal(api.configuration.resolve("title").policy.id, title.id);
  const invalid = [
    { ...policyInput, providerId: randomUUID() }, { ...policyInput, model: "missing" },
    { ...policyInput, parameters: { temperature: 0.2 } }, { ...policyInput, parameters: { topP: 0.8 } },
    { ...policyInput, parameters: { maxOutputTokens: 1.2 } }, { ...policyInput, parameters: { unsupported: true } },
    { ...policyInput, parameters: { thinkingEnabled: "true" } },
    { ...policyInput, parameters: { includeThoughts: false } },
    { ...policyInput, parameters: { vertexSafetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" }] } },
    { ...policyInput, parameters: { reasoningEffort: "invalid" } },
    { ...policyInput, parameters: { thinkingBudgetTokens: 0 } },
    { ...policyInput, parameters: { thinkingBudgetTokens: 1.2 } },
    { ...policyInput, parameters: { verbosity: "invalid" } },
    { ...policyInput, parameters: { thinkingEnabled: false, reasoningEffort: "high" } },
    { ...policyInput, parameters: { thinkingEnabled: false, thinkingBudgetTokens: 100 } },
  ];
  for (const body of invalid) assert.ok((await api.request("/model-policies", "POST", body)).status >= 400);
  assert.equal((await api.request("/model-usages/chat", "PUT", { primaryPolicyId: chat.id, fallbackPolicyIds: [title.id] })).status, 400);
  assert.equal((await api.request("/model-usages/unknown", "PUT", { primaryPolicyId: chat.id })).status, 400);
  assert.equal((await api.request("/model-usages/chat", "PUT", { primaryPolicyId: randomUUID() })).status, 400);
  assert.equal((await api.request("/model-policies", "POST", policyInput, "bad-token")).status, 401);
  assert.equal((await api.request("/model-usages/chat", "PUT", { primaryPolicyId: chat.id }, "bad-token")).status, 401);
  const restored = new ModelConfiguration(new ProviderRegistry(), api.metadata, api.credentials); await restored.initialize();
  assert.deepEqual(restored.settings(), api.configuration.settings());
  assert.equal(restored.resolve("title").policy.model, "cheap-model");
});

test("service defaults are omitted on the wire and provider failures never invoke another configured strategy", async t => {
  let fail = false;
  const remote = await modelServer(t, (request, response) => {
    if (request.path.endsWith("/models")) { response.end(JSON.stringify({ data: [{ id: "test-model" }] })); return; }
    if (fail) { response.writeHead(402); response.end("private upstream error"); return; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk({ content: "ok" }))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`);
  });
  const api = await fixture(t);
  const provider = await api.client.saveProvider(input(remote.baseUrl));
  const policy = await api.client.savePolicy({ name: "Default parameters", providerId: provider.id, model: "test-model", parameters: {} });
  const unused = await api.client.savePolicy({ name: "Other policy", providerId: provider.id, model: "test-model", parameters: { maxOutputTokens: 64 } });
  await api.client.setUsage("chat", { primaryPolicyId: policy.id });
  await api.client.setUsage("default", { primaryPolicyId: unused.id });
  await api.client.setUsage("title", { primaryPolicyId: unused.id });
  const conversation = await api.client.createConversation();
  const run = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "hello" });
  for (let attempt = 0; attempt < 100 && api.service.run(run.id).status === "running"; attempt++) await delay(10);
  const request = remote.requests.find(request => request.path.endsWith("/chat/completions"));
  for (const field of ["temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort", "thinking_token_budget", "verbosity"]) assert.equal(request?.body[field], undefined);
  fail = true;
  const failed = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "again" });
  for (let attempt = 0; attempt < 100 && api.service.run(failed.id).status === "running"; attempt++) await delay(10);
  assert.equal(api.service.run(failed.id).status, "failed");
  assert.equal(remote.requests.filter(request => request.path.endsWith("/chat/completions")).length, 2);
});

test("main policy is inherited by unset features, explicit choices override it, and clearing restores inheritance", async t => {
  const remote = await modelServer(t, (request, response) => {
    if (request.path.endsWith("/models")) { response.end(JSON.stringify({ data: [{ id: "one" }, { id: "two" }] })); return; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk({ content: "ok" }))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`);
  });
  const api = await fixture(t);
  const provider = await api.client.saveProvider(input(remote.baseUrl));
  const first = await api.client.savePolicy({ name: "Main one", providerId: provider.id, model: "one", parameters: { maxOutputTokens: 64 } });
  const second = await api.client.savePolicy({ name: "Main two", providerId: provider.id, model: "two", parameters: { maxOutputTokens: 128 } });
  await api.client.setUsage("default", { primaryPolicyId: first.id });
  assert.equal(api.configuration.resolve("chat").policy.id, first.id);
  assert.equal(api.configuration.resolve("title").policy.id, first.id);
  assert.deepEqual((await api.client.info()).chatPolicy, { id: first.id, name: first.name });
  await assert.rejects(() => api.client.deletePolicy(first.id), /主策略引用/);
  const conversation = await api.client.createConversation();
  const run = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "first" });
  for (let attempt = 0; attempt < 100 && api.service.run(run.id).status === "running"; attempt++) await delay(10);
  assert.equal(api.service.run(run.id).status, "completed");
  assert.equal(run.policy?.id, first.id);
  await api.client.setUsage("title", { primaryPolicyId: first.id });
  await api.client.setUsage("default", { primaryPolicyId: second.id });
  assert.equal(api.configuration.resolve("chat").policy.id, second.id);
  assert.equal(api.configuration.resolve("title").policy.id, first.id);
  const next = await api.client.submit(conversation.id, { requestId: randomUUID(), text: "second" });
  for (let attempt = 0; attempt < 100 && api.service.run(next.id).status === "running"; attempt++) await delay(10);
  assert.equal(next.policy?.id, second.id);
  assert.equal(api.service.run(run.id).policy?.id, first.id);
  const calls = remote.requests.filter(request => request.path.endsWith("/chat/completions"));
  assert.deepEqual(calls.map(call => [call.body.model, call.body.max_completion_tokens]), [["one", 64], ["two", 128]]);
  await api.client.setUsage("title", { primaryPolicyId: null });
  assert.equal(api.configuration.resolve("title").policy.id, second.id);
  await api.client.setUsage("chat", { primaryPolicyId: first.id });
  await api.client.setUsage("default", { primaryPolicyId: null });
  assert.equal(api.configuration.resolve("chat").policy.id, first.id);
  assert.throws(() => api.configuration.resolve("title"), /主策略或该功能/);
  await api.client.setUsage("default", { primaryPolicyId: second.id });
  // An absent feature configuration has the same inheritance semantics as null.
  const stored = await api.metadata.load();
  await api.metadata.save({ ...stored, usages: stored.usages.filter(usage => usage.usage !== "title") });
  const restored = new ModelConfiguration(new ProviderRegistry(), api.metadata, api.credentials); await restored.initialize();
  assert.equal(restored.resolve("title").policy.id, second.id);
  assert.equal(restored.resolve("chat").policy.id, first.id);
  await restored.setUsage("title", { primaryPolicyId: first.id });
  assert.equal(restored.resolve("title").policy.id, first.id);
  await assert.rejects(() => api.client.setUsage("default", { primaryPolicyId: randomUUID() }), /首选策略不存在/);
});
