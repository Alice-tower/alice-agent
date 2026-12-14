import type { ExecutionSnapshot, ModelRequestSummary, RunUsage, TokenCounts } from "../api/contracts.ts";
import { disclosure } from "./chat-message.ts";
import { textElement } from "./request-ui.ts";

type Usage = TokenCounts & { partial?: RunUsage["partial"] };
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const signed = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const statusLabels: Record<ModelRequestSummary["status"], string> = {
  running: "请求中", completed: "已完成", failed: "请求失败", limited: "已达上限",
  cancelled: "已取消", interrupted: "已中断", unknown: "状态未知",
};

export function tokenValue(usage: Usage, key: keyof TokenCounts): string {
  const value = usage[key];
  if (value === null) return "—";
  return (usage.partial?.includes(key) ? "≥ " : "") + number.format(value);
}

export function cacheRate(usage: Usage): number | undefined {
  const { inputTokens, cachedInputTokens, partial } = usage;
  if (!inputTokens || cachedInputTokens === null || cachedInputTokens > inputTokens
    || partial?.includes("inputTokens") || partial?.includes("cachedInputTokens")) return;
  return cachedInputTokens / inputTokens * 100;
}

export function roundChange(current: ModelRequestSummary, previous?: ModelRequestSummary): string {
  if (!previous || previous.runId !== current.runId || previous.turn + 1 !== current.turn) return "";
  const changes = [];
  if (current.inputTokens !== null && previous.inputTokens !== null) {
    changes.push(`输入 ${signed.format(current.inputTokens - previous.inputTokens)} Token`);
  }
  const rate = cacheRate(current);
  const before = cacheRate(previous);
  if (rate !== undefined && before !== undefined) {
    changes.push(`缓存命中率 ${signed.format(rate - before)} 个百分点`);
  }
  return changes.length ? `较上轮　${changes.join("　·　")}` : "";
}

export function elapsed(start: number, end?: number | null): string {
  if (end == null || end < start) return "—";
  const ms = end - start;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${number.format(ms / 1000)} 秒`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.floor(ms / 1000) % 60} 秒`;
}

function totals(usage: Usage) {
  const line = document.createElement("span");
  line.className = "usage-inline";
  if (usage.inputTokens !== null || usage.outputTokens !== null) {
    const input = tokenValue(usage, "inputTokens");
    const output = tokenValue(usage, "outputTokens");
    line.append(textElement("span", `↑ ${input}`), textElement("span", `↓ ${output}`));
    line.title = `输入 ${input} Token，输出 ${output} Token`;
  } else if (usage.totalTokens !== null) {
    line.textContent = `总计 ${tokenValue(usage, "totalTokens")} Token`;
  } else {
    line.textContent = usage.cachedInputTokens === null && usage.reasoningTokens === null ? "用量未记录" : "部分用量";
  }
  return line;
}

function metric(label: string, value: string) {
  const item = document.createElement("div");
  item.append(textElement("dt", label), textElement("dd", value));
  return item;
}

function metrics(usage: Usage) {
  const grid = document.createElement("dl");
  grid.className = "usage-metrics";
  const rate = cacheRate(usage);
  grid.append(
    metric("输入 Token", tokenValue(usage, "inputTokens")),
    metric("输出 Token", tokenValue(usage, "outputTokens")),
    metric("总 Token", tokenValue(usage, "totalTokens")),
    metric("思考 Token", tokenValue(usage, "reasoningTokens")),
    metric("缓存输入", tokenValue(usage, "cachedInputTokens")),
    metric("缓存命中率", rate === undefined ? "—" : `${number.format(rate)}%`),
  );
  return grid;
}

export function runUsageDetails({ id, status, createdAt, firstOutputAt, finishedAt }: ExecutionSnapshot, usage: RunUsage) {
  const details = disclosure(`${id}:usage`);
  details.className = "run-usage";
  const summary = document.createElement("summary");
  const counts = totals(usage);
  const requests = `${number.format(usage.requestCount)} 次请求`;
  // After a crash, finishedAt records when the backend recovered the run.
  const duration = status === "interrupted" ? "—" : elapsed(createdAt, finishedAt);
  summary.setAttribute("aria-label", `任务用量，${counts.title || counts.textContent}，${requests}，耗时 ${duration}`);
  summary.append(counts, textElement("span", requests), textElement("span", duration));
  details.append(summary);
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    if (!details.querySelector("dl")) {
      const grid = metrics(usage);
      grid.append(metric("首次输出", elapsed(createdAt, firstOutputAt)), metric("任务耗时", duration));
      details.append(grid);
      if (usage.partial.length) details.append(textElement("p", "≥ 表示部分请求未上报，仅显示已知用量。"));
    }
    if (document.activeElement === summary) details.scrollIntoView({ block: "nearest" });
  });
  return details;
}

export function requestUsageLine(request: ModelRequestSummary) {
  const line = document.createElement("span");
  line.className = "request-usage-line";
  if (request.status !== "running") line.append(totals(request));
  if (request.status !== "completed") line.append(textElement("span", statusLabels[request.status]));
  if (request.finishedAt !== null) line.append(textElement("span", elapsed(request.createdAt, request.finishedAt)));
  return line;
}

export function renderRequestStatus(status: HTMLElement, request: ModelRequestSummary) {
  status.textContent = statusLabels[request.status];
  status.dataset.status = request.status;
  if (request.finishedAt !== null) status.append(` · ${elapsed(request.createdAt, request.finishedAt)}`);
}

export function renderRequestUsage(pane: HTMLElement, request: ModelRequestSummary, previous?: ModelRequestSummary) {
  pane.replaceChildren(metrics(request));
  const change = roundChange(request, previous);
  if (change) pane.append(textElement("p", change));
}
