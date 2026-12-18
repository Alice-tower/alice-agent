import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as onNextTick } from "node:timers/promises";
import { MAX_IMAGE_REQUEST_BYTES } from "../../src/api/contracts.ts";
import { createPiRuntime, type RuntimeEvent, type RuntimeResult, type RuntimeTool } from "../../src/runtime/index.ts";
import { createBackendTimeTool, textToolResult } from "../../src/tools/index.ts";
import { ProviderError, type CompletionRequest, type CompletionResult, type LlmProvider } from "../../src/provider/index.ts";

const input = { model: "test-model", messages: [{ role: "user" as const, content: "What time is it?" }] };
function result(content: CompletionResult["message"]["content"], finishReason: CompletionResult["finishReason"] = "stop"): CompletionResult {
  return { providerId: "fake", model: "test-model", message: { role: "assistant", content, origin: { providerId: "fake", model: "test-model" } }, finishReason };
}
function provider(stream: LlmProvider["stream"]): LlmProvider {
  return { id: "fake", protocol: "fake", listModels: async () => [{ id: "test-model", name: "Test" }], complete: async () => result([]), stream };
}
type ToolRegistration = Extract<RuntimeEvent, { type: "tool-register" }>;

async function collect(
  events: AsyncIterable<RuntimeEvent>,
  register: (event: ToolRegistration) => void | Promise<void> = event => event.acknowledge(Date.now()),
): Promise<{ events: RuntimeEvent[]; result: RuntimeResult }> {
  const values: RuntimeEvent[] = [];
  for await (const event of events) {
    values.push(event);
    if (event.type === "tool-register") await register(event);
  }
  const done = values.at(-1);
  assert.equal(done?.type, "done");
  if (done?.type !== "done") throw new Error("Missing done event");
  return { events: values, result: done.result };
}
const call = { type: "tool-call" as const, id: "call-time", name: "get_backend_time", arguments: {} };

test("Pi Agent uses Provider, executes a read-only tool, and continues with complete history", async () => {
  const requests: CompletionRequest[] = [];
  const signedCall = { ...call, signature: "c2lnbmVkLXRvb2w=" };
  const origin = { providerId: "fake", model: "test-model", signatureScope: "vertex-project" };
  const llm = provider(async function* (request) {
    requests.push(structuredClone(request));
    yield { type: "start" };
    if (requests.length === 1) {
      const completion = result([signedCall], "tool-calls");
      yield { type: "done", result: { ...completion, message: { ...completion.message, origin } } };
    }
    else {
      yield { type: "reasoning-delta", index: 0, text: "reasoning" };
      yield { type: "text-delta", index: 1, text: "It is now." };
      yield { type: "done", result: result([{ type: "reasoning", text: "reasoning", signature: "reasoning_content" }, { type: "text", text: "It is now." }]) };
    }
  });
  const parameters = { thinkingEnabled: true, reasoningEffort: "high" as const, includeThoughts: false, thinkingBudgetTokens: 4096, verbosity: "low" as const };
  const output = await collect(createPiRuntime().run({ ...input, ...parameters }, { provider: llm, tools: [createBackendTimeTool()], allowedTools: [call.name] }));
  assert.equal(output.result.status, "completed");
  assert.equal(output.result.turns, 2);
  assert.ok(output.events.some(event => event.type === "text-delta" && event.text === "It is now."));
  assert.ok(output.events.some(event => event.type === "reasoning-delta"));
  assert.deepEqual(output.events.filter(event => event.type === "tool-register" || event.type === "tool-start" || event.type === "tool-end")
    .map(event => [event.type, event.turn, event.toolCallId]), [
    ["tool-register", 1, call.id], ["tool-start", 1, call.id], ["tool-end", 1, call.id],
  ]);
  const signedAssistant = { role: "assistant", content: [signedCall], origin };
  assert.deepEqual(requests[1]?.messages.find(message => message.role === "assistant"), signedAssistant);
  assert.deepEqual(output.result.messages.find(message => message.role === "assistant"), signedAssistant);
  const toolResult = requests[1]?.messages.find(message => message.role === "tool");
  assert.equal(toolResult?.role, "tool");
  if (toolResult?.role !== "tool") throw new Error("Missing tool result");
  assert.ok(typeof toolResult.content === "string");
  assert.equal(JSON.parse(toolResult.content).timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(requests[0]?.tools?.[0]?.name, call.name);
  for (const request of requests) {
    assert.deepEqual({ thinkingEnabled: request.thinkingEnabled, reasoningEffort: request.reasoningEffort, includeThoughts: request.includeThoughts,
      thinkingBudgetTokens: request.thinkingBudgetTokens, verbosity: request.verbosity }, parameters);
  }
  const last = output.result.messages.at(-1);
  assert.equal(last?.role, "assistant");
  if (last?.role === "assistant") assert.equal(last.content[0]?.type === "reasoning" && last.content[0].signature, "reasoning_content");
});

test("an oversized image batch keeps completed tool results and stops before further calls or model requests", async () => {
  const block = { type: "image" as const, mimeType: "image/webp", data: "A".repeat(1024 * 1024) };
  const retained = Array<typeof block>(MAX_IMAGE_REQUEST_BYTES / block.data.length - 1).fill(block);
  let requests = 0;
  let executions = 0;
  const tool: RuntimeTool = {
    ...createBackendTimeTool(), name: "view_image",
    execute: async () => {
      executions++;
      return { content: [{ ...block, data: "B".repeat(block.data.length) }] };
    },
  };
  const calls = ["one", "two", "three"].map(id => ({ ...call, id, name: tool.name }));
  const output = await collect(createPiRuntime().run(input, {
    provider: provider(async function* () {
      requests++;
      yield { type: "done", result: result(calls, "tool-calls") };
    }),
    tools: [tool], allowedTools: [tool.name],
    prepareContext: async () => [{ role: "user", content: retained }],
  }));
  assert.equal(output.result.status, "failed");
  assert.equal(output.result.error?.code, "image-request-too-large");
  assert.equal(requests, 1);
  assert.equal(executions, 2);
  assert.deepEqual(output.events.flatMap(event => event.type === "tool-end" && !event.isError ? [event.toolCallId] : []),
    ["one", "two"]);
  assert.deepEqual(output.result.messages.flatMap(message => message.role === "tool" && !message.isError ? [message.toolCallId] : []),
    ["one", "two"]);
});

test("invalid or contradictory thinking controls fail before any model request", async () => {
  let calls = 0;
  const llm = provider(async function* () { calls++; yield { type: "done", result: result([]) }; });
  for (const parameters of [
    { thinkingEnabled: false, reasoningEffort: "high" as const },
    { thinkingEnabled: false, thinkingBudgetTokens: 100 },
    { thinkingBudgetTokens: 0 }, { thinkingBudgetTokens: 1.5 },
  ]) {
    const output = await collect(createPiRuntime().run({ ...input, ...parameters }, { provider: llm, tools: [], allowedTools: [] }));
    assert.equal(output.result.status, "failed");
    assert.equal(output.result.turns, 0);
    assert.equal(output.result.error?.code, "invalid-request");
  }
  assert.equal(calls, 0);
});

test("a tool waits for registration acknowledgement before execute", { timeout: 3_000 }, async () => {
  let executions = 0;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executions++; return textToolResult("saved result"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const registration = Promise.withResolvers<ToolRegistration>();
  const completed = collect(createPiRuntime().run({ ...input, maxTurns: 1 }, {
    provider: llm, tools: [tool], allowedTools: [call.name],
  }), event => { registration.resolve(event); });
  const pending = await registration.promise;
  try {
    await onNextTick();
    assert.equal(executions, 0);
    assert.deepEqual([pending.turn, pending.toolCallId, pending.name], [1, call.id, call.name]);
  } finally { pending.acknowledge(Date.now()); }
  const output = await completed;
  assert.equal(executions, 1);
  assert.ok(output.events.some(event => event.type === "tool-end" && !event.isError && event.content[0]?.type === "text" && event.content[0].text === "saved result"));
});

test("registration rejection prevents task side effects", async () => {
  let executions = 0;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executions++; return textToolResult("unused"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name] }),
    event => event.acknowledge());
  assert.equal(executions, 0);
  assert.equal(output.result.status, "failed");
  assert.equal(output.result.error?.code, "tool-registration");
  assert.ok(output.events.every(event => event.type !== "tool-start" && event.type !== "tool-end"));
});

test("cancellation during registration skips execution even if registration finishes", { timeout: 3_000 }, async () => {
  const controller = new AbortController();
  let executions = 0;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executions++; return textToolResult("unused"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name], signal: controller.signal }),
    event => {
      controller.abort();
      assert.equal(event.signal.aborted, true);
      event.acknowledge(Date.now());
    });
  assert.equal(executions, 0);
  assert.equal(output.result.status, "cancelled");
  assert.ok(output.events.every(event => event.type !== "tool-start" && event.type !== "tool-end"));
  const skipped = output.events.find(event => event.type === "tool-skipped");
  assert.deepEqual(skipped && [skipped.turn, skipped.toolCallId, skipped.name], [1, call.id, call.name]);
});

test("closing an iterator releases a pending tool registration", { timeout: 3_000 }, async () => {
  let executions = 0;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executions++; return textToolResult("unused"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const iterator = createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name] })[Symbol.asyncIterator]();
  let next = await iterator.next();
  while (!next.done && next.value.type !== "tool-register") next = await iterator.next();
  assert.ok(!next.done && next.value.type === "tool-register");
  assert.ok(iterator.return);
  assert.equal((await iterator.return()).done, true);
  assert.equal(next.value.signal.aborted, true);
  assert.equal(executions, 0);
});

test("execution allowlist is enforced independently of model-visible tools", async () => {
  let executed = false;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executed = true; return textToolResult("secret"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [] }));
  assert.equal(executed, false);
  assert.equal(output.result.status, "failed");
  assert.equal(output.result.error?.code, "permission-denied");
  assert.equal(output.result.messages.at(-1)?.role, "tool");
  assert.ok(output.events.every(event => event.type !== "tool-register"));
});

test("tool parameter validation runs before execute", async () => {
  let executed = false;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { executed = true; return textToolResult("unused"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([{ ...call, arguments: { unknown: true } }], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name] }));
  assert.equal(executed, false);
  assert.equal(output.result.status, "failed");
  assert.equal(output.result.error?.code, "tool-error");
  assert.ok(output.events.every(event => event.type !== "tool-register"));
});

test("tool failures are sanitized and do not re-enter the model loop", async () => {
  let requests = 0;
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { throw new Error("API_SECRET private error"); } };
  const llm = provider(async function* () { requests++; yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name] }));
  assert.equal(output.result.status, "failed");
  assert.equal(requests, 1);
  assert.ok(output.events.some(event => event.type === "tool-end" && event.turn === 1 && event.isError));
  assert.doesNotMatch(JSON.stringify(output), /API_SECRET|private error/);
});

test("a failed tool blocks every remaining call in the same batch", async () => {
  const executed: string[] = [];
  const first: RuntimeTool = { ...createBackendTimeTool(), name: "first", execute: async () => { executed.push("first"); throw new Error("failure"); } };
  const second: RuntimeTool = { ...createBackendTimeTool(), name: "second", execute: async () => { executed.push("second"); return textToolResult("must not execute"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([
    { ...call, id: "one", name: "first" }, { ...call, id: "two", name: "second" },
  ], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [first, second], allowedTools: ["first", "second"] }));
  assert.deepEqual(executed, ["first"]);
  assert.equal(output.result.status, "failed");
  const results = output.result.messages.filter(message => message.role === "tool");
  assert.equal(results.length, 2);
  assert.ok(results.every(message => message.isError));
});

test("maxTurns bounds model requests, retaining closed tool history", async () => {
  let requests = 0;
  const llm = provider(async function* () { requests++; yield { type: "done", result: result([{ ...call, id: `call-${requests}` }], "tool-calls") }; });
  const output = await collect(createPiRuntime().run({ ...input, maxTurns: 2 }, { provider: llm, tools: [createBackendTimeTool()], allowedTools: [call.name] }));
  assert.equal(output.result.status, "limited");
  assert.equal(requests, 2);
  assert.equal(output.result.turns, 2);
  assert.equal(output.result.messages.filter(message => message.role === "tool").length, 2);
});

test("output length is a limit, not task success", async () => {
  const llm = provider(async function* () { yield { type: "text-delta", index: 0, text: "partial" }; yield { type: "done", result: result([{ type: "text", text: "partial" }], "length") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [], allowedTools: [] }));
  assert.equal(output.result.status, "limited");
  assert.deepEqual(output.result.messages, input.messages);
  const partial = output.events.find(event => event.type === "assistant-message");
  assert.ok(partial?.type === "assistant-message" && partial.incomplete);
});

test("length-limited messages without deltas still retain unfinished text and reasoning", async () => {
  const content = [{ type: "reasoning" as const, text: "unfinished reasoning" }, { type: "text" as const, text: "unfinished answer" }];
  const llm = provider(async function* () { yield { type: "done", result: result(content, "length") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [], allowedTools: [] }));
  assert.equal(output.result.status, "limited");
  const partial = output.events.find(event => event.type === "assistant-message");
  assert.ok(partial?.type === "assistant-message" && partial.incomplete);
  if (partial?.type === "assistant-message") assert.deepEqual(partial.message.content, content);
  assert.deepEqual(output.result.messages, input.messages);
});

test("Provider failures retain stable safe error codes", async () => {
  const llm = provider(async function* () { throw new ProviderError("authentication", "fake", "Authentication failed"); });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [], allowedTools: [] }));
  assert.equal(output.result.status, "failed");
  assert.equal(output.result.error?.code, "authentication");
});

test("a rejected completion cannot affect the next send or its final usage in the same turn", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const llm = provider(async function* (_request, options) {
    const http = { method: "POST", url: "http://localhost/test" };
    options?.onHttpRequest?.({ ...http, body: "first" });
    options?.onUsage?.({ inputTokens: 1 });
    options?.onHttpRequest?.({ ...http, body: "second" });
    yield { type: "done", result: { ...result([{ type: "text", text: "ok" }]), usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } } };
  });
  const finished: unknown[] = [];
  const output = await collect(createPiRuntime().run(input, {
    provider: llm, tools: [], allowedTools: [],
    onModelRequest: (turn, _context, request) => async (status, usage) => {
      finished.push({ turn, body: request.body, status, usage });
      if (request.body === "first") throw new Error("observer failed");
    },
  }));
  assert.equal(output.result.status, "completed");
  assert.equal(logged.mock.callCount(), 1);
  assert.deepEqual(finished, [
    { turn: 1, body: "first", status: "failed", usage: { inputTokens: 1 } },
    { turn: 1, body: "second", status: "completed", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
  ]);
});

test("throwing request completions run only once and cannot replace the model outcome", { timeout: 2000 }, async t => {
  const logged = t.mock.method(console, "error", () => {});
  for (const fail of [false, true]) {
    const statuses: string[] = [];
    const llm = provider(async function* (_request, options) {
      options?.onHttpRequest?.({ method: "POST", url: "http://localhost/test", body: "{}" });
      if (fail) throw new ProviderError("network", "fake", "Network failure");
      yield { type: "done", result: result([{ type: "text", text: "ok" }]) };
    });
    const output = await collect(createPiRuntime().run(input, {
      provider: llm, tools: [], allowedTools: [],
      onModelRequest: () => status => {
        statuses.push(status);
        throw new Error("private observer error");
      },
    }));
    assert.equal(output.result.status, fail ? "failed" : "completed");
    assert.equal(output.result.error?.code, fail ? "network" : undefined);
    assert.deepEqual(statuses, [output.result.status]);
  }
  assert.equal(logged.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(logged.mock.calls.map(call => call.arguments)), /private observer error/);
});

test("a finished model turn ignores late provider callbacks during iterator cleanup", async () => {
  const sends: number[] = [];
  const llm = provider(async function* (_request, options) {
    const http = { method: "POST", url: "http://localhost/test", body: "{}" };
    options?.onHttpRequest?.(http);
    try {
      yield { type: "done", result: result([{ type: "text", text: "ok" }]) };
    } finally {
      options?.onUsage?.({ totalTokens: 99 });
      options?.onHttpRequest?.(http);
    }
  });
  const output = await collect(createPiRuntime().run(input, {
    provider: llm, tools: [], allowedTools: [],
    onModelRequest: turn => { sends.push(turn); return undefined; },
  }));
  assert.equal(output.result.status, "completed");
  assert.deepEqual(sends, [1]);
});

test("total timeout settles even if a Provider ignores AbortSignal", async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const release = Promise.withResolvers<void>();
    const llm = provider(async function* (_request, options) {
      options?.onHttpRequest?.({ method: "POST", url: "http://localhost/test", body: "{}" });
      await release.promise;
      options?.onHttpRequest?.({ method: "POST", url: "http://localhost/late", body: "{}" });
      yield { type: "start" };
    });
    const sends: string[] = [];
    const statuses: string[] = [];
    const output = await collect(createPiRuntime().run({ ...input, timeoutMs: 30 }, {
      provider: llm, tools: [], allowedTools: [],
      onModelRequest: (_turn, _context, http) => {
        sends.push(http.url);
        return status => { statuses.push(status); };
      },
    }));
    release.resolve();
    await onNextTick();
    assert.deepEqual(sends, ["http://localhost/test"]);
    assert.deepEqual(statuses, ["limited"]);
    assert.equal(output.result.status, "limited");
    assert.equal(output.result.error?.code, "timeout");
  } finally { clearTimeout(keepAlive); }
});

test("an already-cancelled run never starts a model request", async () => {
  let called = false;
  const llm = provider(async function* () { called = true; yield { type: "done", result: result([]) }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [], allowedTools: [], signal: AbortSignal.abort() }));
  assert.equal(called, false);
  assert.equal(output.result.status, "cancelled");
  assert.equal(output.result.error?.code, "cancelled");
  assert.equal(output.result.turns, 0);
  assert.deepEqual(output.result.messages, input.messages);
});

test("cancellation closes pending tool history without waiting for an uncooperative tool", async () => {
  const controller = new AbortController();
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute: async () => { controller.abort(); await new Promise<void>(() => {}); return textToolResult("unused"); } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name], signal: controller.signal }));
  assert.equal(output.result.status, "cancelled");
  assert.equal(output.result.messages.at(-1)?.role, "tool");
  assert.ok(output.events.some(event => event.type === "tool-start" && event.turn === 1));
  assert.ok(output.events.every(event => event.type !== "tool-end"));
});

test("cancellation preserves a tool failure observed before the wait was aborted", async () => {
  const controller = new AbortController();
  const tool: RuntimeTool = { ...createBackendTimeTool(), execute() {
    queueMicrotask(() => controller.abort());
    throw new Error("private failure");
  } };
  const llm = provider(async function* () { yield { type: "done", result: result([call], "tool-calls") }; });
  const output = await collect(createPiRuntime().run(input, { provider: llm, tools: [tool], allowedTools: [call.name], signal: controller.signal }));
  assert.equal(output.result.status, "cancelled");
  assert.ok(output.events.some(event => event.type === "tool-end" && event.turn === 1 && event.isError));
  assert.doesNotMatch(JSON.stringify(output), /private failure/);
});

test("per-turn context hook receives project message contracts", async () => {
  let prepared = 0;
  const llm = provider(async function* (request) {
    assert.equal(request.messages[0]?.role, "system");
    yield { type: "done", result: result([{ type: "text", text: "OK" }]) };
  });
  const output = await collect(createPiRuntime().run(input, {
    provider: llm, tools: [], allowedTools: [],
    prepareContext: async messages => { prepared++; return [{ role: "system", content: "rule" }, ...messages]; },
  }));
  assert.equal(prepared, 1);
  assert.equal(output.result.status, "completed");
});

test("thinking starts before the provider produces its first event", async t => {
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let providerFinished = false;
  const llm = provider(async function* (_request, options) {
    await gate.promise;
    assert.equal(options?.signal?.aborted, false);
    providerFinished = true;
    yield { type: "done", result: result([{ type: "text", text: "完整答案" }]) };
  });
  const iterator = createPiRuntime().run(input, { provider: llm, tools: [], allowedTools: [] })[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value?.type, "message-start");
  assert.equal(providerFinished, false);
  gate.resolve();
  const remaining: RuntimeEvent[] = [];
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    remaining.push(next.value);
  }
  assert.equal(providerFinished, true);
  assert.equal(remaining.at(-1)?.type, "done");
});

test("tool replay keeps image order, call identity and signed reasoning in the next task", async () => {
  const history: CompletionRequest["messages"] = [
    ...input.messages,
    { role: "assistant", content: [
      { type: "reasoning", text: "look", signature: "reasoning_content" },
      { ...call, signature: "c2lnbmVk" },
    ], origin: { providerId: "fake", model: input.model } },
    { role: "tool", toolCallId: call.id, name: call.name, isError: false, content: [
      { type: "image", mimeType: "image/webp", data: "bGVmdA==" },
      { type: "text", text: "between" },
      { type: "image", mimeType: "image/webp", data: "cmlnaHQ=" },
    ] },
    { role: "user", content: "compare" },
  ];
  const llm = provider(async function* (request) {
    assert.deepEqual(request.messages, history);
    yield { type: "done", result: result([{ type: "text", text: "OK" }]) };
  });
  const output = await collect(createPiRuntime().run({ ...input, messages: history }, { provider: llm, tools: [], allowedTools: [] }));
  assert.equal(output.result.status, "completed");
});

test("invalid image data cannot enter a request or leak through tool errors", async () => {
  let requests = 0;
  const llm = provider(async function* () {
    requests++;
    yield { type: "done", result: result([call], "tool-calls") };
  });
  const image = { type: "image" as const, mimeType: "image/webp", data: "private!invalid" };
  const tool: RuntimeTool = { ...createBackendTimeTool(), async execute() { return { content: [image] }; } };
  const services = { provider: llm, tools: [tool], allowedTools: [tool.name] };
  const rejected = await collect(createPiRuntime().run({ ...input, messages: [{ role: "user", content: [image] }] }, services));
  assert.equal(rejected.result.error?.code, "invalid-request");
  assert.equal(requests, 0);
  const output = await collect(createPiRuntime().run(input, services));
  assert.equal(output.result.error?.code, "tool-error");
  assert.ok(output.events.some(event => event.type === "tool-end" && event.isError));
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify([rejected, output]), /private!invalid/);
});
