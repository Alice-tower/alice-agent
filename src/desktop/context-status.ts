import { isRunActive, TOKENS_PER_K, type ExecutionSnapshot, type ModelRequestScope, type TokenCounts } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { element, textElement } from "./request-ui.ts";
import { cacheRate, tokenValue } from "./token-usage.ts";

const decimals = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1, useGrouping: false });
const exact = new Intl.NumberFormat("zh-CN");

export function requestTotal({ totalTokens, inputTokens, outputTokens }: TokenCounts): number | null {
  if (totalTokens !== null) return totalTokens;
  if (inputTokens === null || outputTokens === null) return null;
  const sum = inputTokens + outputTokens;
  return Number.isSafeInteger(sum) ? sum : null;
}

export function contextMeter(total: number | null, threshold: number | undefined) {
  const percent = total === null || !threshold ? null : total / threshold * 100;
  const difference = total === null || !threshold ? null : total - threshold;
  // Rounding must not make a small non-zero request look empty or cross the threshold.
  const precise = total !== null && (total < 100 || (difference !== null && Math.abs(difference) <= 50));
  const used = total === null ? "—" : (precise ? total / TOKENS_PER_K : decimals.format(total / TOKENS_PER_K)) + "K";
  const limit = threshold ? threshold / TOKENS_PER_K + "K" : "—";
  let ratio = percent === null ? "" : decimals.format(percent) + "%";
  if (ratio === "0%" && total) ratio = "<0.1%";
  if (ratio === "100%" && difference) ratio = difference > 0 ? ">100%" : "<100%";
  return {
    count: `${used} / ${limit}`, ratio, difference,
    segments: [0, 1, 2, 3].map(index => Math.min(100, Math.max(0, (percent ?? 0) * 4 - index * 100))),
  };
}

export class ContextStatus {
  readonly #bridge: DesktopBridge;
  readonly #status = element<HTMLDetailsElement>("context-status");
  readonly #count = element("context-count");
  readonly #percent = element("context-percent");
  readonly #cache = element("context-cache-rate");
  readonly #detail = element("context-status-detail");
  readonly #segments = this.#status.querySelectorAll<HTMLElement>(".context-meter i");
  #threshold: number | undefined;
  #scope: ModelRequestScope | undefined;
  #revision = "";
  #generation = 0;
  // null denotes no completed request. An unavailable reading must not be shown as zero.
  #usage: TokenCounts | null | undefined = null;
  #error: string | undefined;

  constructor(bridge: DesktopBridge) {
    this.#bridge = bridge;
    this.#render();
  }

  setThreshold(tokens: number | undefined) {
    this.#threshold = tokens;
    this.#render();
  }

  sync(scope: ModelRequestScope | undefined, run: ExecutionSnapshot | undefined) {
    const revision = run ? `${run.id}:${run.turns}:${isRunActive(run.status)}` : "";
    const changed = scope !== this.#scope;
    if (!changed && revision === this.#revision && !this.#error) return;
    if (changed) this.#status.open = false;
    this.#scope = scope;
    this.#revision = revision;
    const generation = ++this.#generation;
    this.#error = undefined;
    if (changed || !run) {
      this.#usage = run ? undefined : null;
      this.#render();
    }
    if (scope && run) void this.#refresh(scope, generation);
  }

  async #refresh(scope: ModelRequestScope, generation: number) {
    try {
      const result = await this.#bridge.latestRequestUsage(scope);
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.#usage = result.value;
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#usage = undefined;
      this.#error = error instanceof Error ? error.message : "请稍后重试。";
    }
    this.#render();
  }

  #render() {
    const usage = this.#usage;
    const total = usage === null ? 0 : usage ? requestTotal(usage) : null;
    const { count, ratio, difference, segments } = contextMeter(total, this.#threshold);
    const rate = usage ? cacheRate(usage) : undefined;
    this.#count.textContent = count;
    this.#percent.textContent = ratio;
    this.#cache.textContent = rate === undefined ? "—" : decimals.format(rate) + "%";
    this.#status.classList.toggle("at-limit", difference !== null && difference >= 0);
    this.#segments.forEach((segment, index) => segment.style.setProperty("--fill", segments[index] + "%"));

    if (this.#error) this.#detail.textContent = "读取用量失败。" + this.#error;
    else if (!usage) this.#detail.textContent = usage === null ? "暂无已完成的模型请求。" : "正在读取用量…";
    else {
      const items = [
        "上次请求（Token）", "输入 " + tokenValue(usage, "inputTokens"), "输出 " + tokenValue(usage, "outputTokens"),
        "总计 " + (total === null ? "—" : exact.format(total)), "缓存输入 " + tokenValue(usage, "cachedInputTokens"),
      ];
      if (difference !== null) {
        items.push(difference === 0 ? "已达压缩阈值" :
          (difference > 0 ? "超出阈值 " : "距阈值 ") + exact.format(Math.abs(difference)));
      }
      this.#detail.replaceChildren(...items.map(item => textElement("span", item)));
    }
    if (!this.#threshold) this.#detail.append(textElement("span", "压缩阈值暂不可用。"));
  }
}
