import type { ContextAssembly, ModelRequestDetail } from "../api/contracts.ts";
import type { RequestMessage } from "./request-messages.ts";

export interface LoadedRequest {
  detail: ModelRequestDetail;
  inputCreatedAt: number;
  messages: RequestMessage[] | undefined;
  declarations: string[] | undefined;
  start?: number;
  note: string;
}

type Assembly = ModelRequestDetail["assembly"];
export type Rule = ContextAssembly["rules"][number];

// Count before protocol conversion. Multiple prompts share one system message,
// while a provider can combine several tool results into one transmitted message.
export function composition({ initial, round }: Pick<Assembly, "initial" | "round">, messages: RequestMessage[] | undefined) {
  const roles = round.messageRoles;
  const system = roles[0] === "system" ? 1 : 0;
  const history = initial.historyMessages;
  const input = system + history;
  if (roles.lastIndexOf("user") !== input || roles.lastIndexOf("system") !== system - 1) return;
  if (history > 0 && roles[system] !== "user") return;
  const aligned = messages?.length === roles.length && roles.every((role, i) =>
    messages[i]?.role === role || (role === "system" && messages[i]?.role === "developer"));
  const starts: number[] = [];
  let end = system;
  for (const source of initial.historyRuns) {
    starts.push(end);
    end += source.messageCount;
  }
  const located = aligned && end === input && starts.every(index => roles[index] === "user")
    && roles.filter(role => role === "user").length === starts.length + 1;
  return { system, history, input, execution: roles.length - input - 1, aligned, historyStarts: located ? starts : [] };
}

export function duration(ms: number): string {
  if (ms < 0) return `−${duration(-ms)}`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = (ms % 60_000) / 1_000;
  return [minutes && `${minutes} 分钟`, (seconds || !minutes) && `${seconds} 秒`].filter(Boolean).join(" ");
}

export function byInterval(rule: Rule) {
  return rule.kind === "user-prefix" && (rule.value === 3 || rule.value === 4);
}

export function ruleDecision(rule: Rule, initial: ContextAssembly) {
  const { value, applied } = rule;
  const disabled = value === false || value === 0;
  const mode = typeof value === "boolean" ? (value ? "开" : "关")
    : rule.kind === "user-prefix" && typeof value === "number"
      ? ["关", "临时注入", "永久注入", "按间隔临时注入", "按间隔永久注入"][value] ?? String(value)
      : String(value);
  if (disabled && applied) return { status: "异常", mode, reason: "快照同时记录了关闭和已加入" };
  if (disabled) return { status: "已关闭", mode, reason: "" };
  const status = applied ? "已加入" : "已跳过";
  if (byInterval(rule) && initial.inputGap) {
    const { thresholdMs, elapsedMs, previousInputAt } = initial.inputGap;
    if (elapsedMs !== undefined) {
      const passed = elapsedMs > thresholdMs;
      const comparison = `间隔 ${duration(elapsedMs)} ${passed ? ">" : "≤"} ${duration(thresholdMs)}`;
      return { status, mode, reason: !applied && passed ? `${comparison}，跳过原因未记录` : comparison };
    }
    if (previousInputAt === undefined && !applied) return { status, mode, reason: "首次输入，无上次输入时间" };
  }
  if (applied) return { status, mode, reason: "" };
  if (rule.id === "rule.input-source") return { status, mode, reason: "本次没有来源数据" };
  if (rule.kind === "conversation-history" && initial.historyMessages === 0) return { status, mode, reason: "没有可带入的历史消息" };
  return { status, mode, reason: "跳过原因未记录" };
}

// IDs may repeat across historical runs. Pair each result with its preceding
// assistant turn only, and only link records that match the captured result list.
export function toolLinks(results: Assembly["round"]["toolResults"], messages: RequestMessage[] | undefined) {
  const links: { name: string; id: string; call?: number; result: number }[] = [];
  let assistant: number | undefined;
  for (const [index, message] of (messages ?? []).entries()) {
    if (message.role !== "tool") {
      assistant = message.role === "assistant" ? index : undefined;
      continue;
    }
    // A native Chat tool message represents one result even with multiple images.
    // Gemini nests images under each response. Supplemental Chat images are separate
    // protocol messages. In both cases the non-image part already owns the result.
    const resultParts = message.protocolRole === "tool"
      ? message.parts.filter(part => part.tool).slice(0, 1)
      : message.parts.filter(part => !part.image);
    for (const { tool } of resultParts) {
      if (!tool) continue;
      const call = assistant !== undefined && tool.id && messages?.[assistant]?.parts.some(
        part => part.tool?.id === tool.id && part.tool.name === tool.name,
      ) ? assistant : undefined;
      links.push({ ...tool, call, result: index });
    }
  }
  return results.map(({ name, toolCallId }, i) => {
    const link = links[i];
    if (links.length === results.length && link?.name === name && toolCallId && link.id === toolCallId) {
      return { name, toolCallId, call: link.call, result: link.result };
    }
    return { name, toolCallId };
  });
}
