import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextAssembly, ModelRequestDetail } from "../../src/api/contracts.ts";
import { composition, ruleDecision, toolLinks, type Rule } from "../../src/desktop/request-assembly.ts";
import { requestMessages } from "../../src/desktop/request-messages.ts";

const empty: ContextAssembly = { rules: [], historyMessages: 0, historyRuns: [], userPrefix: [] };
const time: Rule = { kind: "user-prefix", id: "rule.message-time", displayName: "时间", value: 3, applied: false };

test("composition counts merged prompts once and maps historical inputs only when the message boundaries agree", () => {
  const initial: ContextAssembly = {
    ...empty, historyMessages: 6, historyRuns: [
      { runId: "1", inputPreview: "a", messageCount: 4 },
      { runId: "6", inputPreview: "b", messageCount: 2 },
    ],
    rules: ["a", "b"].map(id => ({ kind: "system-prompt", id, displayName: id, applied: true, value: true })),
  };
  const round: ModelRequestDetail["assembly"]["round"] = {
    messageRoles: ["system", "user", "assistant", "tool", "assistant", "user", "assistant", "user", "assistant", "tool"],
    tools: [], toolResults: [],
  };
  const messages = requestMessages(JSON.stringify({ messages: round.messageRoles.map(role => ({ role, content: "example" })) }));
  assert.ok(messages);
  assert.deepEqual(composition({ initial, round }, messages), {
    system: 1, history: 6, input: 7, execution: 2, aligned: true, historyStarts: [1, 5],
  });
  const truncated = composition({ initial, round }, messages.slice(1));
  assert.equal(truncated?.aligned, false);
  assert.deepEqual(truncated?.historyStarts, []);
  assert.deepEqual(composition({ initial: { ...initial, historyRuns: [] }, round }, messages)?.historyStarts, []);
  assert.equal(composition({ initial: empty, round }, messages), undefined);
});

test("rule decisions distinguish disabled, missing input data, empty history and unknown skip reasons", () => {
  assert.equal(ruleDecision({ ...time, value: 0 }, empty).status, "已关闭");
  assert.equal(ruleDecision({ ...time, value: 1, applied: true }, empty).status, "已加入");
  assert.equal(ruleDecision({ ...time, value: 0, applied: true }, empty).status, "异常");
  const source = ruleDecision({ ...time, id: "rule.input-source", value: true }, empty);
  assert.equal(source.status, "已跳过");
  assert.match(source.reason, /没有来源数据/);
  assert.match(ruleDecision({ ...time, kind: "conversation-history", value: true }, empty).reason, /历史消息/);
  assert.match(ruleDecision(time, empty).reason, /未记录/);
});

test("gap explanations use the recorded threshold, including first input and exact boundaries", () => {
  const thresholdMs = 900_000;
  const check = (elapsedMs: number, applied: boolean) => ruleDecision({ ...time, applied }, {
    ...empty, inputGap: { thresholdMs, elapsedMs, previousInputAt: 0 },
  });
  assert.match(ruleDecision(time, { ...empty, inputGap: { thresholdMs } }).reason, /首次输入/);
  assert.equal(check(0, false).reason, "间隔 0 秒 ≤ 15 分钟");
  assert.equal(check(thresholdMs, false).reason, "间隔 15 分钟 ≤ 15 分钟");
  assert.equal(check(thresholdMs + 1, true).reason, "间隔 15 分钟 0.001 秒 > 15 分钟");
  assert.match(check(thresholdMs + 1, false).reason, /未记录/);
});

test("tool links respect repeated IDs and never guess a call across another assistant message", () => {
  const tool = { name: "clock", toolCallId: "a" };
  const call = { role: "assistant", tool_calls: [{ id: "a", function: { name: "clock", arguments: "{}" } }] };
  const result = { role: "tool", tool_call_id: "a", content: "12:00" };
  const messages = requestMessages(JSON.stringify({ messages: [call, result, call, result] }));
  assert.deepEqual(toolLinks([tool, tool], messages), [
    { ...tool, call: 0, result: 1 }, { ...tool, call: 2, result: 3 },
  ]);
  const other = requestMessages(JSON.stringify({ messages: [call, { role: "assistant", content: "other" }, result] }));
  assert.equal(toolLinks([tool], other)[0]?.call, undefined);
  assert.deepEqual(toolLinks([tool], undefined), [tool]);
  assert.deepEqual(toolLinks([tool], messages), [tool]);
  const vertex = requestMessages(JSON.stringify({ contents: [
    { role: "user", parts: [{ functionResponse: { name: "clock", response: { output: "12:00" } } }] },
  ] }));
  assert.deepEqual(toolLinks([tool], vertex), [tool]);
});
