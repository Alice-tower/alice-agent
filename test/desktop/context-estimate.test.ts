import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelRequestDetail } from "../../src/api/contracts.ts";
import { apportion, contextBreakdown } from "../../src/desktop/context-estimate.ts";
import { composition } from "../../src/desktop/request-assembly.ts";
import { requestPayload } from "../../src/desktop/request-messages.ts";

type Roles = ModelRequestDetail["assembly"]["round"]["messageRoles"];
function breakdown(body: unknown, messageRoles: Roles, historyMessages = 0, tools: string[] = []) {
  const { messages, declarations } = requestPayload(JSON.stringify(body)) ?? {};
  const parts = composition({
    initial: { historyMessages, historyRuns: [], rules: [], userPrefix: [] },
    round: { messageRoles, tools, toolResults: [] },
  }, messages);
  assert.ok(parts);
  return contextBreakdown(parts, messages, declarations, tools.length);
}

test("input weighs Han and full-width punctuation twice, counts code points and ignores request parameters", () => {
  const { weights } = breakdown({
    messages: [
      { role: "developer", content: "中，𠀀。" }, { role: "user", content: "abc" },
      { role: "assistant", content: "1!" }, { role: "user", content: "试🙂" },
    ],
    model: "ignored", temperature: 0.5, stream: true, max_tokens: 1234,
  }, ["system", "user", "assistant", "user"], 2);
  assert.deepEqual(weights, [8, 5, 3, 0, 0]);
});

test("OpenAI declarations are separate from historical and current calls and their results", () => {
  const fn = { name: "clock", description: "test", parameters: { type: "object" } };
  const call = { role: "assistant", tool_calls: [{ id: "a", function: { name: "clock", arguments: "{}" } }] };
  const result = { role: "tool", tool_call_id: "a", content: "好" };
  const { rows, weights } = breakdown({
    messages: [{ role: "user", content: "a" }, call, result, { role: "user", content: "bb" }, call, result],
    tools: [{ type: "function", function: fn }],
  }, ["user", "assistant", "tool", "user", "assistant", "tool"], 3, ["clock"]);
  assert.deepEqual(rows.map(row => row.count), [0, 3, 1, 2, 1]);
  assert.deepEqual(weights, [0, 10, 2, 9, JSON.stringify(fn).length]);
});

test("Vertex counts individual declarations, compact arguments and visible thought text without signatures", () => {
  const functions = [{ name: "one", description: "读" }, { name: "two" }];
  const { rows, weights } = breakdown({
    systemInstruction: { parts: [{ text: "提示" }] },
    contents: [
      { role: "user", parts: [{ text: "a" }, { text: "b" }] },
      { role: "model", parts: [
        { thought: true, text: "查", thoughtSignature: "opaque" },
        { functionCall: { name: "one", args: { x: 1 } } },
      ] },
      { role: "user", parts: [{ functionResponse: { name: "one", response: { output: "ok" } } }] },
    ],
    tools: [{ functionDeclarations: functions }],
  }, ["system", "user", "assistant", "tool"], 0, ["one", "two"]);
  assert.equal(rows[4]?.count, 2);
  assert.deepEqual(weights, [4, 0, 2, 14, functions.reduce((n, fn) => n + JSON.stringify(fn).length, 1)]);
});

test("preserve counts without guessing weights for merged messages, unknown formats or no content", () => {
  const merged = breakdown({ contents: [
    { role: "user", parts: [{ text: "hi" }] },
    { role: "model", parts: [{ functionCall: { name: "one" } }] },
    { role: "user", parts: ["one", "two"].map(name => ({ functionResponse: { name, response: { output: 1 } } })) },
  ] }, ["user", "assistant", "tool", "tool"]);
  assert.equal(merged.weights, undefined);
  assert.equal(merged.rows[3]?.count, 3);
  assert.equal(breakdown({}, ["user"]).weights, undefined);
  assert.equal(breakdown({ messages: [{ role: "user", content: "" }] }, ["user"]).weights, undefined);
  assert.equal(breakdown({ messages: [{ role: "user", content: "hi" }], tools: [{}] }, ["user"]).weights, undefined);
});

test("integer allocations preserve totals, including reported zero and tied remainders", () => {
  assert.deepEqual(apportion([1, 1, 1, 0, 0], 1000), [334, 333, 333, 0, 0]);
  assert.deepEqual(apportion([1, 2, 7], 3), [0, 1, 2]);
  assert.deepEqual(apportion([1, 2, 3], 0), [0, 0, 0]);
  const amounts = apportion([123, 4, 567, 890, 0], Number.MAX_SAFE_INTEGER);
  assert.equal(amounts.reduce((sum, part) => sum + part, 0), Number.MAX_SAFE_INTEGER);
});

test("image requests keep provider totals without distributing them by character count", () => {
  for (const data of ["YWJj", "[image omitted, sha256=" + "a".repeat(64) + "]"]) {
    const { weights } = breakdown({ messages: [{ role: "user", content: [
      { type: "text", text: "describe" }, { type: "image_url", image_url: { url: "data:image/webp;base64," + data } },
    ] }] }, ["user"]);
    assert.equal(weights, undefined);
  }
});
