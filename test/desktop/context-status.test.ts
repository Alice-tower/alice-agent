import assert from "node:assert/strict";
import { test } from "node:test";
import { contextMeter, requestTotal } from "../../src/desktop/context-status.ts";

test("context uses the reported request total or the exact input and output sum, without adjusting for cache or thinking", () => {
  const usage = { inputTokens: 3000, outputTokens: 300, totalTokens: null, cachedInputTokens: 2000, reasoningTokens: 50 };
  assert.equal(requestTotal({ ...usage, totalTokens: 3410 }), 3410);
  assert.equal(requestTotal({ ...usage, totalTokens: 0 }), 0);
  assert.equal(requestTotal(usage), 3300);
  assert.equal(requestTotal({ ...usage, outputTokens: null }), null);
  assert.equal(requestTotal({ ...usage, inputTokens: null }), null);
  assert.equal(requestTotal({ ...usage, inputTokens: Number.MAX_SAFE_INTEGER }), null);
});

test("the four meter segments fill continuously and only the bar is capped at the compression threshold", () => {
  const meter = (total: number | null) => contextMeter(total, 128_000);
  assert.deepEqual(meter(0), { count: "0K / 128K", ratio: "0%", difference: -128000, segments: [0, 0, 0, 0] });
  assert.deepEqual(meter(32_000).segments, [100, 0, 0, 0]);
  assert.deepEqual(meter(64_000).segments, [100, 100, 0, 0]);
  assert.deepEqual(meter(83_200), { count: "83.2K / 128K", ratio: "65%", difference: -44800, segments: [100, 100, 60, 0] });
  assert.deepEqual(meter(96_000).segments, [100, 100, 100, 0]);
  assert.deepEqual(meter(128_000), { count: "128K / 128K", ratio: "100%", difference: 0, segments: [100, 100, 100, 100] });
  assert.deepEqual(meter(153_600), { count: "153.6K / 128K", ratio: "120%", difference: 25600, segments: [100, 100, 100, 100] });
  assert.deepEqual(meter(null), { count: "— / 128K", ratio: "", difference: null, segments: [0, 0, 0, 0] });
  assert.deepEqual(contextMeter(1100, undefined), { count: "1.1K / —", ratio: "", difference: null, segments: [0, 0, 0, 0] });
});

test("small counts and near-threshold values remain distinguishable from zero and 100%", () => {
  assert.equal(contextMeter(1, 128_000).count, "0.001K / 128K");
  assert.equal(contextMeter(1, 128_000).ratio, "<0.1%");
  assert.equal(contextMeter(127_999, 128_000).ratio, "<100%");
  assert.equal(contextMeter(128_001, 128_000).ratio, ">100%");
  assert.equal(contextMeter(128_001, 128_000).count, "128.001K / 128K");
});
