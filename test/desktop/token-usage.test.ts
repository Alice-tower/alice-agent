import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelRequestSummary } from "../../src/api/contracts.ts";
import { cacheRate, elapsed, roundChange, tokenValue } from "../../src/desktop/token-usage.ts";

const first: ModelRequestSummary = {
  id: "1", runId: "1", turn: 1, model: "test", status: "completed", createdAt: 100, finishedAt: 300,
  inputTokens: 1200, outputTokens: 0, totalTokens: null, cachedInputTokens: 600, reasoningTokens: null,
};
const second = { ...first, id: "2", turn: 2, inputTokens: 200, cachedInputTokens: 40 };

test("token counts distinguish known zero, missing fields and partial totals", () => {
  assert.equal(tokenValue(first, "outputTokens"), "0");
  assert.equal(tokenValue(first, "totalTokens"), "—");
  assert.equal(tokenValue({ ...first, partial: ["inputTokens"] }, "inputTokens"), "≥ 1,200");
  assert.equal(tokenValue({ ...first, partial: ["inputTokens"] }, "cachedInputTokens"), "600");
});

test("cache rate needs complete, comparable input and cache counts", () => {
  assert.equal(cacheRate(first), 50);
  assert.equal(cacheRate({ ...first, cachedInputTokens: 0 }), 0);
  assert.equal(cacheRate({ ...first, cachedInputTokens: null }), undefined);
  assert.equal(cacheRate({ ...first, inputTokens: 0, cachedInputTokens: 0 }), undefined);
  assert.equal(cacheRate({ ...first, cachedInputTokens: 1201 }), undefined);
  assert.equal(cacheRate({ ...first, partial: ["cachedInputTokens"] }), undefined);
  assert.equal(cacheRate({ ...first, partial: ["inputTokens"] }), undefined);
  assert.equal(cacheRate({ ...first, partial: ["outputTokens"] }), 50);
});

test("changes compare adjacent rounds of one task and only metrics reported for both", () => {
  assert.match(roundChange(second, first), /输入 -1,000 Token.*缓存命中率 -30 个百分点/);
  assert.match(roundChange(second, { ...first, cachedInputTokens: null }), /输入 -1,000 Token$/);
  assert.equal(roundChange(second, { ...first, inputTokens: null }), "");
  assert.equal(roundChange(second), "");
  assert.equal(roundChange({ ...second, turn: 3 }, first), "");
  assert.equal(roundChange({ ...second, runId: "2" }, first), "");
  assert.equal(roundChange(second, second), "");
});

test("elapsed time preserves zero and does not invent missing or negative durations", () => {
  assert.equal(elapsed(50, 50), "0 ms");
  assert.equal(elapsed(50, 1400), "1.4 秒");
  assert.equal(elapsed(50, 62100), "1 分 2 秒");
  assert.equal(elapsed(50, 40), "—");
  assert.equal(elapsed(50, null), "—");
  assert.equal(elapsed(50), "—");
});
