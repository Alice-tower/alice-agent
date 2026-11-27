import type { ModelParameters } from "../api/contracts.ts";
import { vertexSafetySummary } from "./vertex-safety-form.ts";

/** Use the same parameter description for saved policies and fixed task snapshots. */
export function modelParameterSummary(parameters: ModelParameters): string {
  const verbosity = { low: "简洁", medium: "适中", high: "详细" };
  return [
    parameters.maxOutputTokens === undefined ? "" : `输出上限 ${parameters.maxOutputTokens} Token`,
    parameters.thinkingEnabled === undefined ? "" : parameters.thinkingEnabled ? "思考 开启" : "思考 关闭",
    parameters.reasoningEffort === undefined ? "" : `思考强度 ${parameters.reasoningEffort}`,
    parameters.includeThoughts === undefined ? "" : parameters.includeThoughts ? "思考摘要 开启" : "思考摘要 关闭",
    parameters.thinkingBudgetTokens === undefined ? "" : `思考预算 ${parameters.thinkingBudgetTokens} Token`,
    parameters.verbosity === undefined ? "" : `回答详略 ${verbosity[parameters.verbosity]}`,
    vertexSafetySummary(parameters.vertexSafetySettings),
  ].filter(Boolean).join(" · ") || "服务默认参数";
}
