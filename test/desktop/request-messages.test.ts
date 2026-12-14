import assert from "node:assert/strict";
import { test } from "node:test";
import { addedFrom, requestMessages } from "../../src/desktop/request-messages.ts";

test("OpenAI and DeepSeek request messages retain multipart text, reasoning, calls and tool results", () => {
  const messages = requestMessages(JSON.stringify({ messages: [
    { role: "system", content: "原始系统提示\n第二行" },
    { role: "user", content: [{ type: "text", text: "第一段" }, { type: "text", text: "<script>第二段</script>" }] },
    { role: "assistant", reasoning_content: "调用时钟", content: null, tool_calls: [
      { id: "a", type: "function", function: { name: "clock", arguments: '{"zone":"本地"}' } },
    ] },
    { role: "tool", tool_call_id: "a", content: "12:30" },
  ] }));
  assert.ok(messages);
  assert.deepEqual(messages.map(item => item.role), ["system", "user", "assistant", "tool"]);
  assert.equal(messages[0]?.parts[0]?.text, "原始系统提示\n第二行");
  assert.deepEqual(messages[1]?.parts.map(part => part.text), ["第一段", "<script>第二段</script>"]);
  assert.deepEqual(messages[2]?.parts, [
    { label: "思考", text: "调用时钟" }, { label: "工具调用 · clock · a", tool: { name: "clock", id: "a" }, text: '{"zone":"本地"}' },
  ]);
  assert.deepEqual(messages[3]?.parts, [{ label: "工具结果 · clock · a", tool: { name: "clock", id: "a" }, text: "12:30" }]);
});

test("Vertex puts the instruction first and keeps grouped function responses in one wire message", () => {
  const systemInstruction = { parts: [{ text: "提示词" }] };
  const initial = { systemInstruction, contents: [{ role: "user", parts: [{ text: "查询" }] }] };
  const messages = requestMessages(JSON.stringify({ systemInstruction, contents: [
    ...initial.contents,
    { role: "model", parts: [
      { thought: true, text: "先读取", thoughtSignature: "opaque" },
      { functionCall: { name: "clock", args: {} } },
    ] },
    { role: "user", parts: [
      { functionResponse: { name: "clock", response: { output: "12:30" } } },
      { functionResponse: { name: "clock", response: { error: "失败" } } },
    ] },
  ] }));
  assert.ok(messages);
  assert.deepEqual(messages.map(item => item.role), ["system", "user", "assistant", "tool"]);
  assert.equal(messages[0]?.parts[0]?.text, "提示词");
  assert.deepEqual(messages[2]?.parts, [{ label: "思考", text: "先读取" }, { label: "工具调用 · clock", tool: { name: "clock", id: "" }, text: "{}" }]);
  assert.deepEqual(messages[3]?.parts, [{ label: "工具结果 · clock", tool: { name: "clock", id: "" }, text: "12:30" }, { label: "工具错误 · clock", tool: { name: "clock", id: "" }, text: "失败" }]);
  assert.equal(addedFrom(messages, requestMessages(JSON.stringify(initial))), 2);
});

test("only an intact earlier message sequence establishes additions, including repeated messages", () => {
  const read = (...texts: string[]) => requestMessages(JSON.stringify({ messages: texts.map(content => ({ role: "user", content })) }))!;
  const current = read("a", "b", "b");
  assert.equal(addedFrom(current, read("a", "b")), 2);
  assert.equal(addedFrom(current, current), 3);
  assert.equal(addedFrom(current, undefined), undefined);
  assert.equal(addedFrom(current, read("a", "c")), undefined);
  assert.equal(addedFrom(current, read("a", "b", "b", "d")), undefined);
  assert.equal(requestMessages("bad json"), undefined);
  assert.equal(requestMessages('{"unrecognized":true}'), undefined);
});
