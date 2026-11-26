import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { ProviderMessage } from "../../src/provider/contracts.ts";
import { toPiMessages } from "../../src/provider/pi-messages.ts";

test("Vertex replays the thought signature only within its originating project, provider and model", () => {
  const model: Model<"google-vertex"> = {
    id: "gemini-3-flash-preview", name: "Gemini", api: "google-vertex", provider: "provider-id",
    baseUrl: "", reasoning: true, input: ["text"], contextWindow: 5000, maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const project = "original-project";
  const signature = "YXV0aGVudGljLXRvb2w=";
  const history: ProviderMessage[] = [
    { role: "user", content: "Read the clock." },
    {
      role: "assistant", origin: { providerId: model.provider, model: model.id, signatureScope: project },
      content: [{ type: "tool-call", name: "read_clock", id: "call-one", arguments: {}, signature }],
    },
    { role: "tool", toolCallId: "call-one", name: "read_clock", content: "12:34" },
  ];
  const scenarios = [
    { destination: model, scope: project, expected: signature },
    { destination: model, scope: "replacement-project", expected: undefined },
    { destination: { ...model, provider: "another-provider" }, scope: project, expected: undefined },
    { destination: { ...model, id: "gemini-3-pro-preview" }, scope: project, expected: undefined },
  ];
  for (const { destination, scope, expected } of scenarios) {
    const converted = convertMessages(destination, normalizeContext({ messages: toPiMessages(history, destination, scope) }));
    const parts = converted.flatMap(message => message.parts ?? []);
    const call = parts.find(part => part.functionCall);
    assert.equal(call?.functionCall?.name, "read_clock");
    assert.ok(parts.some(part => part.functionResponse?.name === "read_clock"));
    assert.equal(call?.thoughtSignature, expected);
  }
});
