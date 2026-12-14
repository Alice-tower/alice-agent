import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { CompletionRequest, ModelHttpRequest, ProviderEvent } from "../../src/provider/contracts.ts";
import { ProviderError } from "../../src/provider/errors.ts";
import { googleVertexAdapter } from "../../src/provider/google-vertex.ts";

const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const fixture = {
  id: "vertex-fixture", protocol: "google-vertex", baseUrl: "https://aiplatform.googleapis.com",
  serviceAccount: {
    projectId: "fixture-project", clientEmail: "vertex-test@fixture-project.iam.gserviceaccount.com",
    privateKey: keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), privateKeyId: "fixture-key",
  },
  settings: { location: "global" },
};
const request: CompletionRequest = {
  model: "gemini-4-neon", messages: [{ role: "user", content: "What time is it?" }],
  tools: [{ name: "time", description: "Get the time", parameters: { type: "object" } }],
};
const safetySettings = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE", method: "SEVERITY" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH", method: "PROBABILITY" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
] satisfies CompletionRequest["vertexSafetySettings"];
const toolSignature = "dG9vbC1zaWduYXR1cmU=";
const reply = (content: unknown) => Response.json(content);
const sse = (...chunks: unknown[]) => new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
  headers: { "content-type": "text/event-stream" },
});

function mockGoogle(
  t: TestContext,
  send: (url: URL, init: RequestInit) => Response | Promise<Response>,
  beforeToken?: (init: RequestInit, attempt: number) => Promise<void>,
) {
  let tokenRequests = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "oauth2.googleapis.com") {
      assert.equal(url.pathname, "/token");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      const claims = new URLSearchParams(String(init.body));
      const [header, payload, signature] = (claims.get("assertion") ?? "").split(".");
      assert.ok(header && payload && signature);
      const identity = JSON.parse(Buffer.from(payload, "base64url").toString());
      assert.equal(identity.iss, fixture.serviceAccount.clientEmail);
      assert.equal(identity.scope, "https://www.googleapis.com/auth/cloud-platform");
      assert.ok(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), keyPair.publicKey, Buffer.from(signature, "base64url")));
      tokenRequests++;
      await beforeToken?.(init, tokenRequests);
      return reply({ access_token: "fixture-token", token_type: "Bearer", expires_in: 3600 });
    }
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture-token");
    assert.equal(headers.get("x-goog-api-key"), null);
    return send(url, init);
  });
  return () => tokenRequests;
}

test("Vertex discovers first-party Gemini conversation models with an authenticated, paginated catalog", async t => {
  const priorBaseUrl = process.env.GOOGLE_VERTEX_BASE_URL;
  process.env.GOOGLE_VERTEX_BASE_URL = "https://unexpected.invalid";
  t.after(() => {
    if (priorBaseUrl === undefined) delete process.env.GOOGLE_VERTEX_BASE_URL;
    else process.env.GOOGLE_VERTEX_BASE_URL = priorBaseUrl;
  });
  const tokenRequests = mockGoogle(t, (url, init) => {
    assert.equal(url.origin, "https://us-central1-aiplatform.googleapis.com");
    assert.equal(url.pathname, "/v1beta1/publishers/google/models");
    assert.equal(new Headers(init.headers).get("x-goog-user-project"), fixture.serviceAccount.projectId);
    if (url.searchParams.get("pageToken") === "next") {
      return reply({ publisherModels: [
        { name: "publishers/google/models/gemini-4-neon-001@default" },
        { name: "publishers/google/models/gemini-4-neon-001", displayName: "Gemini 4 Neon" },
      ] });
    }
    return reply({ nextPageToken: "next", publisherModels: [
      { name: "publishers/google/models/gemini-2.5-flash" },
      { name: "publishers/google/models/gemini-3.8-flash@default" },
      { name: "publishers/google/models/preview-gemini-3.9-flash" },
      { name: "publishers/google/models/preview-gemini-4.1-flash" },
      { name: "publishers/google/models/gemini-flash-001" },
      { name: "publishers/google/models/gemini-4-image" },
      { name: "publishers/google/models/gemma-4-flash" },
      { name: "publishers/google/models/gemini-embedding-001" },
      { name: "publishers/google/models/gemini-2.5-flash-image" },
      { name: "publishers/google/models/gemini-nano-banana-2.1" },
      { name: "publishers/google/models/gemini-omni-flash-preview" },
      { name: "publishers/google/models/gemini-omni-1.1-flash-preview" },
      { name: "publishers/google/models/gemini-omni-1.2-flash@default" },
      { name: "publishers/anthropic/models/gemini-fake" },
      { name: "projects/fixture-project/locations/us-central1/models/gemini-tuned" },
    ] });
  });
  const provider = googleVertexAdapter.create({ ...fixture, settings: { location: "us-central1" } });
  const models = await provider.listModels();
  assert.deepEqual(models.map(({ id }) => id), ["preview-gemini-4.1-flash", "gemini-flash-001", "gemini-4-neon-001"]);
  assert.equal(tokenRequests(), 1);
});

test("Vertex uses US and EU multi-region endpoints for discovery and inference", async t => {
  for (const location of ["us", "eu"]) {
    await t.test(location, async region => {
      const tokenRequests = mockGoogle(region, (url, init) => {
        assert.equal(url.origin, `https://aiplatform.${location}.rep.googleapis.com`);
        if (init.method === "GET") {
          assert.equal(url.pathname, "/v1beta1/publishers/google/models");
          return reply({ publisherModels: [{ name: `publishers/google/models/${request.model}` }] });
        }
        assert.equal(url.pathname, `/v1/projects/fixture-project/locations/${location}/publishers/google/models/${request.model}:streamGenerateContent`);
        return sse({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Done." }] } }] });
      });
      const provider = googleVertexAdapter.create({ ...fixture, settings: { location } });
      assert.deepEqual((await provider.listModels()).map(model => model.id), [request.model]);
      assert.equal((await provider.complete(request)).finishReason, "stop");
      assert.equal(tokenRequests(), 1);
    });
  }
});

test("Vertex streams native tool calls and replays their signatures while reusing the SDK token", async t => {
  let requests = 0;
  const records: ModelHttpRequest[] = [];
  const observe = { onHttpRequest: (record: ModelHttpRequest) => { records.push(record); } };
  const tokenRequests = mockGoogle(t, (url, init) => {
    assert.equal(url.origin, "https://aiplatform.googleapis.com");
    assert.equal(url.pathname, "/v1/projects/fixture-project/locations/global/publishers/google/models/gemini-4-neon:streamGenerateContent");
    assert.equal(url.searchParams.get("alt"), "sse");
    assert.deepEqual(records.at(-1), { method: "POST", url: url.href, body: init.body });
    const body = JSON.parse(String(init.body));
    if (++requests === 1) {
      assert.deepEqual(body.generationConfig, { maxOutputTokens: 64, thinkingConfig: { includeThoughts: true } });
      assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["time"] } });
      return sse({ candidates: [{ content: { parts: [{ text: "I need the time.", thought: true }] } }] }, {
        responseId: "response-1", candidates: [{ finishReason: "STOP", content: { parts: [
          { functionCall: { id: "call-1", name: "time", args: {} }, thoughtSignature: toolSignature },
        ] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 17 },
      });
    }
    assert.equal(body.generationConfig?.thinkingConfig, undefined);
    assert.deepEqual(body.contents[1], { role: "model", parts: [
      { text: "I need the time.", thought: true },
      { functionCall: { id: "call-1", name: "time", args: {} }, thoughtSignature: toolSignature },
    ] });
    assert.deepEqual(body.contents[2].parts[0].functionResponse, { id: "call-1", name: "time", response: { output: "3 PM" } });
    return sse({ modelVersion: "gemini-4-neon-001", candidates: [{ finishReason: "STOP", content: { parts: [{ text: "It is 3 PM." }] } }] });
  });
  const provider = googleVertexAdapter.create(fixture);
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream({ ...request, toolChoice: { name: "time" }, maxOutputTokens: 64, includeThoughts: true }, observe)) events.push(event);
  assert.deepEqual(events.map(event => event.type), ["start", "reasoning-delta", "tool-call-delta", "tool-call", "done"]);
  const tail = events.at(-1);
  assert.ok(tail?.type === "done");
  assert.equal(tail.result.finishReason, "tool-calls");
  assert.equal(tail.result.responseId, "response-1");
  assert.deepEqual(tail.result.message.content[1], { type: "tool-call", id: "call-1", name: "time", arguments: {}, signature: toolSignature });
  assert.equal(tail.result.usage?.outputTokens, 5);
  assert.equal(tail.result.usage?.reasoningTokens, 3);
  const result = await provider.complete({ ...request, messages: [
    ...request.messages, tail.result.message, { role: "tool", toolCallId: "call-1", name: "time", content: "3 PM" },
  ] }, observe);
  assert.deepEqual(result.message.content, [{ type: "text", text: "It is 3 PM." }]);
  assert.equal(result.model, "gemini-4-neon-001");
  assert.equal(result.usage, undefined);
  assert.equal(tokenRequests(), 1);
  assert.equal(requests, 2);
  assert.equal(records.length, 2);
});

test("Vertex reports partial usage without default zeros and counts thoughts once in the output", async t => {
  mockGoogle(t, () => sse(
    { usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 0 }, candidates: [{ content: { parts: [{ text: "ok" }] } }] },
    { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 17 },
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "." }] } }] },
  ));
  const reports: unknown[] = [];
  await googleVertexAdapter.create(fixture).complete(request, { onUsage: counts => reports.push(counts) });
  assert.deepEqual(reports, [
    { inputTokens: 12, cachedInputTokens: 0 },
    { inputTokens: 12, outputTokens: 5, reasoningTokens: 3, totalTokens: 17 },
  ]);
});

test("Vertex merges separate candidate and thought counters using their latest values", async t => {
  const chunks = [
    { promptTokenCount: 12, candidatesTokenCount: 2, cachedContentTokenCount: 0 },
    { thoughtsTokenCount: 3 },
    { candidatesTokenCount: 4, totalTokenCount: 19 },
    { thoughtsTokenCount: 0, totalTokenCount: 16 },
  ];
  mockGoogle(t, () => sse(...chunks.map((usageMetadata, index) => ({
    usageMetadata, candidates: [{ content: { parts: [{ text: "." }] }, ...(index === chunks.length - 1 && { finishReason: "STOP" }) }],
  }))));
  const outputs: (number | undefined)[] = [];
  const completion = await googleVertexAdapter.create(fixture).complete(request, {
    onUsage: counts => outputs.push(counts.outputTokens),
  });
  assert.deepEqual(outputs, [2, 5, 7, 4]);
  assert.deepEqual(completion.usage, { inputTokens: 12, outputTokens: 4, totalTokens: 16, reasoningTokens: 0, cachedInputTokens: 0 });
});

test("Vertex replays thought signatures on their original text parts, including empty ones", async t => {
  const parts = [
    { text: "Thinking. ", thought: true },
    { text: "Still thinking.", thought: true, thoughtSignature: "YQ==" },
    { text: "A " },
    { text: "signed ", thoughtSignature: "Yg==" },
    { text: "answer", thoughtSignature: "Yw==" },
    { text: "." },
    { text: "", thoughtSignature: "ZA==" },
  ];
  let requests = 0;
  mockGoogle(t, (_url, init) => {
    if (++requests === 1) return sse(
      { candidates: [{ content: { parts: parts.slice(0, 4) } }] },
      { candidates: [{ content: { parts: parts.slice(4) } }] },
      { candidates: [{ finishReason: "STOP", content: { parts: [{ thoughtSignature: "ZQ==" }] } }] },
    );
    const { contents } = JSON.parse(String(init.body));
    assert.deepEqual(contents[1], { role: "model", parts: [...parts, { text: "", thoughtSignature: "ZQ==" }] });
    return sse({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Follow-up." }] } }] });
  });
  const provider = googleVertexAdapter.create(fixture);
  const initial = await provider.complete(request);
  const followUp = await provider.complete({ ...request, messages: [
    ...request.messages, initial.message, { role: "user", content: "Continue." },
  ] });
  assert.deepEqual(followUp.message.content, [{ type: "text", text: "Follow-up." }]);
  assert.equal(requests, 2);
});

test("Vertex sends thinking levels and thought summary preferences independently", async t => {
  const payloads: { generationConfig?: { thinkingConfig?: unknown } }[] = [];
  mockGoogle(t, (_url, init) => {
    payloads.push(JSON.parse(String(init.body)));
    return sse({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Done." }] } }] });
  });
  const provider = googleVertexAdapter.create(fixture);
  const selections = [
    { model: "gemini-4-neon" },
    { model: "gemini-4-argon", reasoningEffort: "low" },
    { model: "gemini-4-carbon", reasoningEffort: "medium" },
    { model: "gemini-4-neon", reasoningEffort: "high" },
    { model: "gemini-4-neon", reasoningEffort: "xhigh" },
    { model: "gemini-4-hydrogen", reasoningEffort: "xhigh" },
    { model: "gemini-flash-001", reasoningEffort: "low" },
    { model: "gemini-4-neon", includeThoughts: true },
    { model: "gemini-4-neon", includeThoughts: false },
    { model: "gemini-4-neon", reasoningEffort: "xhigh", includeThoughts: true },
    { model: "gemini-4-argon", reasoningEffort: "medium", includeThoughts: false },
  ] as const;
  for (const selection of selections) await provider.complete({ ...request, ...selection });
  assert.deepEqual(payloads.map(payload => payload.generationConfig?.thinkingConfig), [
    undefined,
    ...["LOW", "MEDIUM", "HIGH", "XHIGH", "XHIGH", "LOW"].map(thinkingLevel => ({ thinkingLevel })),
    { includeThoughts: true },
    { includeThoughts: false },
    { thinkingLevel: "XHIGH", includeThoughts: true },
    { thinkingLevel: "MEDIUM", includeThoughts: false },
  ]);
});

test("Vertex sends only explicit safety settings alongside generationConfig", async t => {
  const payloads: Record<string, unknown>[] = [];
  mockGoogle(t, (_url, init) => {
    payloads.push(JSON.parse(String(init.body)));
    return sse({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Done." }] } }] });
  });
  const provider = googleVertexAdapter.create(fixture);
  for (const vertexSafetySettings of [undefined, [], safetySettings.slice(0, 3), safetySettings]) {
    await provider.complete({ ...request, reasoningEffort: "medium", vertexSafetySettings });
  }
  assert.deepEqual(payloads.map(payload => Object.hasOwn(payload, "safetySettings")), [false, false, true, true]);
  assert.deepEqual(payloads.map(payload => payload.safetySettings), [undefined, undefined, safetySettings.slice(0, 3), safetySettings]);
  assert.deepEqual(payloads[3]?.generationConfig, { thinkingConfig: { thinkingLevel: "MEDIUM" } });
});

test("Vertex safety settings leave standard response errors unchanged", async t => {
  const cases = [
    {
      reply: () => sse({ promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "private upstream details" } }),
      error: { code: "protocol", message: "Google Vertex completion failed." },
    },
    {
      reply: () => sse({ candidates: [{ finishReason: "SAFETY" }] }),
      error: { code: "protocol", message: "Google Vertex completion failed." },
    },
    {
      reply: () => Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "private upstream details" } }, { status: 400 }),
      error: { code: "http", status: 400, message: "Provider request failed (HTTP 400)." },
    },
  ];
  const responses = cases.flatMap(({ reply }) => [reply(), reply()]);
  mockGoogle(t, () => {
    const response = responses.shift();
    assert.ok(response, "Unexpected Vertex request");
    return response;
  });
  const provider = googleVertexAdapter.create(fixture);
  for (const { error } of cases) {
    await assert.rejects(provider.complete(request), error);
    await assert.rejects(provider.complete({ ...request, vertexSafetySettings: safetySettings }), error);
  }
});

test("Vertex cancels catalog requests while OAuth token acquisition is pending", async t => {
  const started = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (input: URL | string | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://oauth2.googleapis.com");
    started.resolve();
    return new Promise<Response>(() => undefined);
  });
  const provider = googleVertexAdapter.create(fixture);
  const controller = new AbortController();
  const result = assert.rejects(provider.listModels({ signal: controller.signal }), { code: "cancelled" });
  await started.promise;
  controller.abort();
  await result;
});

test("Vertex starts a fresh OAuth exchange after the token transport times out", async t => {
  const firstDeadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  let timeoutCount = 0;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    assert.equal(milliseconds, 5_000);
    return ++timeoutCount === 1 ? firstDeadline.signal : realTimeout(milliseconds);
  });
  let transportAborted = false;
  const tokenRequests = mockGoogle(t, () => reply({
    publisherModels: [{ name: `publishers/google/models/${request.model}` }],
  }), async (init, attempt) => {
    if (attempt !== 1) return;
    const signal = init.signal;
    assert.ok(signal);
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        transportAborted = true;
        reject(signal.reason);
      }, { once: true });
      setImmediate(() => firstDeadline.abort(new DOMException("Fixture OAuth timeout", "TimeoutError")));
    });
  });
  const provider = googleVertexAdapter.create(fixture);
  await assert.rejects(provider.listModels(), { code: "network" });
  assert.equal(transportAborted, true);
  assert.equal(tokenRequests(), 1);
  assert.deepEqual((await provider.listModels()).map(model => model.id), [request.model]);
  assert.equal(tokenRequests(), 2);
  assert.equal(timeoutCount, 2);
});

test("Vertex rejects unsupported models and settings and reports cloud errors without response bodies", async t => {
  const tokenRequests = mockGoogle(t, () => Response.json({ error: { message: "fixture body that must remain private" } }, { status: 403 }));
  const provider = googleVertexAdapter.create(fixture);
  await assert.rejects(provider.complete({ ...request, model: "gemini-omni-1.2-flash" }), { code: "invalid-request" });
  await assert.rejects(provider.complete({ ...request, model: "gemini-3.8-flash" }), { code: "invalid-request" });
  await assert.rejects(provider.complete({ ...request, model: "gemini-4-argon", reasoningEffort: "xhigh" }), { code: "invalid-request" });
  await assert.rejects(provider.complete({ ...request, reasoningEffort: "minimal" }), { code: "invalid-request" });
  await assert.rejects(provider.complete({ ...request, reasoningEffort: "max" }), { code: "invalid-request" });
  const repeatedSetting = safetySettings[0]!;
  await assert.rejects(provider.complete({ ...request, vertexSafetySettings: [repeatedSetting, repeatedSetting] }), { code: "invalid-request" });
  assert.equal(tokenRequests(), 0);
  for (const operation of [() => provider.listModels(), () => provider.complete(request)]) {
    await assert.rejects(operation(), (error: unknown) => error instanceof ProviderError
      && error.code === "authentication" && error.status === 403 && error.message === "Provider request failed (HTTP 403).");
  }
});
