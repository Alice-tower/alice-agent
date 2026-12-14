import assert from "node:assert/strict";
import { test } from "node:test";
import { ProviderError, ProviderRegistry, type CompletionRequest, type ModelHttpRequest } from "../../src/provider/index.ts";
import { chunk, fixture, sse } from "./fixture.ts";

const request: CompletionRequest = { model: "deepseek-flash", messages: [{ role: "user", content: "Hello" }] };
const thinkingCases: { name: string; parameters: Partial<CompletionRequest>; thinking?: { type: string }; effort?: string }[] = [
  { name: "service defaults", parameters: {} },
  { name: "enable without inventing an effort", parameters: { thinkingEnabled: true }, thinking: { type: "enabled" } },
  { name: "disable with the DeepSeek field", parameters: { thinkingEnabled: false }, thinking: { type: "disabled" } },
  { name: "effort alone", parameters: { reasoningEffort: "max" }, effort: "max" },
  { name: "explicit effort", parameters: { thinkingEnabled: true, reasoningEffort: "low" }, thinking: { type: "enabled" }, effort: "low" },
];

for (const scenario of thinkingCases) {
  test(`DeepSeek thinking: ${scenario.name}`, async t => {
    const server = await fixture(t, (_, response) => sse(response, [chunk({ reasoning_content: "Consider." }), chunk({ content: "OK" }, "stop")]));
    const provider = new ProviderRegistry().add({ id: "deepseek-service", protocol: "deepseek", baseUrl: server.baseUrl, apiKey: "deepseek-test-key" });
    const records: ModelHttpRequest[] = [];
    const result = await provider.complete({ ...request, ...scenario.parameters, maxOutputTokens: 128 }, { onHttpRequest: record => { records.push(record); } });
    const call = server.requests[0];
    assert.equal(provider.protocol, "deepseek");
    assert.equal(call?.headers.authorization, "Bearer deepseek-test-key");
    assert.deepEqual(records, [{ method: "POST", url: `${server.baseUrl}/chat/completions`, body: call?.rawBody }]);
    assert.equal(call?.body.model, request.model);
    assert.deepEqual(call?.body.thinking, scenario.thinking);
    assert.equal(call?.body.reasoning_effort, scenario.effort);
    assert.equal(call?.body.max_tokens, 128);
    for (const field of ["max_completion_tokens", "verbosity", "thinking_token_budget", "enable_thinking"]) assert.equal(call?.body[field], undefined);
    assert.ok(result.message.content.some(part => part.type === "reasoning" && part.signature === "reasoning_content"));
    assert.equal(result.finishReason, "stop");
  });
}

test("DeepSeek discovers models, omits unset limits, and reads usage on the final content chunk", async t => {
  const server = await fixture(t, (captured, response) => {
    if (captured.path.endsWith("/models")) {
      response.end(JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] })); return;
    }
    sse(response, [{ ...chunk({ content: "OK" }, "stop"), usage: {
      prompt_tokens: 20, completion_tokens: 12, total_tokens: 32,
      prompt_cache_hit_tokens: 8, completion_tokens_details: { reasoning_tokens: 10 },
    } }]);
  });
  const provider = new ProviderRegistry().add({ id: "deepseek-service", protocol: "deepseek", baseUrl: server.baseUrl, apiKey: "deepseek-test-key" });
  assert.deepEqual((await provider.listModels()).map(model => model.id), ["deepseek-flash", "deepseek-v4-pro"]);
  const reports: unknown[] = [];
  const result = await provider.complete(request, { onUsage: counts => reports.push(counts) });
  assert.equal(server.requests[1]?.body.max_tokens, undefined);
  assert.equal(server.requests[1]?.body.max_completion_tokens, undefined);
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 12, totalTokens: 32, cachedInputTokens: 8, reasoningTokens: 10 });
  assert.deepEqual(reports, [result.usage]);
});

test("DeepSeek rejects unsupported parameters before any upstream call", async t => {
  const server = await fixture(t, (_, response) => sse(response, [chunk({ content: "OK" }, "stop")]));
  const provider = new ProviderRegistry().add({ id: "deepseek-service", protocol: "deepseek", baseUrl: server.baseUrl, apiKey: "deepseek-test-key" });
  for (const parameters of [
    { verbosity: "low" as const }, { thinkingBudgetTokens: 1024 }, { reasoningEffort: "medium" as const },
    { reasoningEffort: "minimal" as const }, { reasoningEffort: "xhigh" as const },
    { vertexSafetySettings: [{ category: "HARM_CATEGORY_HARASSMENT" as const, threshold: "BLOCK_ONLY_HIGH" as const }] },
  ]) {
    await assert.rejects(() => provider.complete({ ...request, ...parameters }), error => error instanceof ProviderError && error.code === "invalid-request");
  }
  assert.equal(server.requests.length, 0);
});

test("DeepSeek preserves signed reasoning and supplies an empty reasoning field for tool history when needed", async t => {
  const server = await fixture(t, (_, response) => sse(response, [chunk({ content: "OK" }, "stop")]));
  const provider = new ProviderRegistry().add({ id: "deepseek-service", protocol: "deepseek", baseUrl: server.baseUrl, apiKey: "deepseek-test-key" });
  const tool = { name: "read_time", description: "Read time", parameters: { type: "object" } };
  for (const includeReasoning of [true, false]) {
    await provider.complete({ ...request, tools: [tool], messages: [
      ...request.messages,
      { role: "assistant", origin: { providerId: provider.id, model: request.model }, content: [
        ...(includeReasoning ? [{ type: "reasoning" as const, text: "Read the clock.", signature: "reasoning_content" }] : []),
        { type: "tool-call", id: "clock-1", name: tool.name, arguments: {} },
      ] },
      { role: "tool", toolCallId: "clock-1", name: tool.name, content: "12:00" },
    ] });
  }
  for (const [index, captured] of server.requests.entries()) {
    const messages = captured.body.messages as Record<string, unknown>[];
    assert.equal(messages.find(message => message.role === "assistant")?.reasoning_content, index === 0 ? "Read the clock." : "");
  }
  await assert.rejects(() => provider.complete({ ...request, tools: [tool], toolChoice: "required" }), error => error instanceof ProviderError && error.code === "invalid-request");
  assert.equal(server.requests.length, 2);
});

test("DeepSeek requires a credential and its documented output length field", () => {
  const registry = new ProviderRegistry();
  for (const config of [
    { id: "no-key", protocol: "deepseek", baseUrl: "https://api.deepseek.com" },
    { id: "wrong-field", protocol: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "test-key", settings: { maxTokensField: "both" } },
  ]) assert.throws(() => registry.add(config), error => error instanceof ProviderError && error.code === "configuration");
  assert.deepEqual(registry.list(), []);
});
