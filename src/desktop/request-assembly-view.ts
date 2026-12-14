import type { ContextAssembly } from "../api/contracts.ts";
import { contextGroups } from "./context-directory.ts";
import { byInterval, composition, duration, ruleDecision, toolLinks, type LoadedRequest, type Rule } from "./request-assembly.ts";
import { roleLabel } from "./request-messages.ts";
import { button, textElement } from "./request-ui.ts";

const inputTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});
type Jump = (index: number) => void;

function section(label: string, summary = "") {
  const group = document.createElement("section");
  group.setAttribute("aria-label", label);
  const header = document.createElement("header");
  header.append(textElement("h3", label), textElement("span", summary));
  group.append(header);
  return group;
}

function disclosure(label: string, open = false) {
  const details = document.createElement("details");
  details.open = open;
  details.append(textElement("summary", label));
  return details;
}

function messageNumber(index: number) { return `#${String(index + 1).padStart(2, "0")}`; }

function jumpLink(label: string, index: number, jump: Jump) {
  const link = button(label, () => jump(index));
  link.className = "assembly-link";
  link.title = `查看消息 ${messageNumber(index)}`;
  return link;
}

type Breakdown = ReturnType<typeof composition>;

function overview({ detail, messages }: LoadedRequest, parts: Breakdown, jump: Jump) {
  const { messageRoles } = detail.assembly.round;
  const total = messageRoles.length;
  const sent = messages && messages.length !== total ? ` · 实际发送 ${messages.length} 条` : "";
  const group = section("上下文构成", `组装 ${total} 条消息${sent}`);
  if (!parts) {
    group.append(textElement("p", "无法从快照确认各部分的消息范围。"));
    return group;
  }
  const bar = document.createElement("div");
  bar.className = "assembly-bar";
  bar.setAttribute("aria-hidden", "true");
  const legend = document.createElement("div");
  legend.className = "assembly-legend";
  const items = [
    ["系统提示词", parts.system, 0], ["会话历史", parts.history, parts.system],
    ["本次输入", 1, parts.input], ["任务执行", parts.execution, parts.input + 1],
  ] as const;
  for (const [name, count, index] of items) {
    const segment = document.createElement("span");
    segment.style.flexGrow = String(count);
    bar.append(segment);
    const item = parts.aligned && count ? jumpLink(name, index, jump) : textElement("span", name);
    item.append(textElement("strong", String(count)));
    legend.append(item);
  }
  group.append(bar, legend);
  if (messages && !parts.aligned) group.append(textElement("p", "发送时消息结构有变化，构成按协议转换前的快照统计。"));
  return group;
}

function changes({ detail, messages, start, note }: LoadedRequest, jump: Jump) {
  if (detail.turn === 1) return section("本轮变化", "首次组装");
  if (!messages || start === undefined) {
    const group = section("本轮变化");
    group.append(textElement("p", note || "无法解析本轮请求体，暂时无法比较。"));
    return group;
  }
  const group = section("本轮变化", `相比第 ${detail.turn - 1} 轮 · 新增 ${messages.length - start} 条`);
  for (const [index, message] of messages.entries()) {
    if (index < start) continue;
    const link = jumpLink("", index, jump);
    link.classList.add("assembly-change");
    const tools = message.parts.filter(part => part.tool).map(part => part.label);
    const preview = tools.length ? tools.join("、") : message.parts[0]?.text.slice(0, 120);
    link.append(textElement("code", messageNumber(index)), textElement("strong", roleLabel(message.role)),
      textElement("span", preview || "空消息"));
    group.append(link);
  }
  return group;
}

function ruleRow(rule: Rule, initial: ContextAssembly, inputCreatedAt: number) {
  const { status, mode, reason } = ruleDecision(rule, initial);
  const row = document.createElement("div");
  row.className = "assembly-rule";
  const name = textElement("strong", rule.displayName);
  const id = textElement("code", rule.id);
  const state = textElement("span", status);
  state.dataset.status = status;
  state.title = `配置值 ${JSON.stringify(rule.value)} · applied=${rule.applied}`;
  const setting = typeof rule.value === "boolean" ? (reason && rule.value ? "已开启" : "") : mode;
  const info = textElement("span", [setting, reason].filter(Boolean).join(" · "));
  const prefix = initial.userPrefix.find(part => part.ruleId === rule.id);
  const gap = byInterval(rule) && initial.inputGap;
  const heading = document.createElement(gap || prefix ? "summary" : "div");
  heading.className = "assembly-rule-line";
  const title = document.createElement("span");
  title.append(name, id);
  heading.append(title, info, state);
  if (gap || prefix) {
    const more = document.createElement("details");
    more.append(heading);
    if (gap) {
      const previous = gap.previousInputAt === undefined ? "无" : inputTime.format(gap.previousInputAt);
      more.append(textElement("p", `上次输入  ${previous}　 本次输入  ${inputTime.format(inputCreatedAt)}`),
        textElement("p", `触发条件  输入间隔超过 ${duration(gap.thresholdMs)}`));
    }
    if (prefix) {
      const json = textElement("pre", JSON.stringify(prefix.data, null, 2));
      json.className = "detail-text";
      more.append(textElement("p", prefix.lifetime === "temporary" ? "临时前置" : "永久前置"), json);
    }
    row.append(more);
  } else row.append(heading);
  return row;
}

function historySources(group: HTMLElement, runs: ContextAssembly["historyRuns"], parts: Breakdown, jump: Jump) {
  if (!runs.length) return;
  const list = disclosure(`历史来源 · ${runs.length} 次输入`, runs.length <= 3);
  for (const [index, { runId, inputPreview, messageCount }] of runs.entries()) {
    const start = parts?.historyStarts[index];
    const row = document.createElement("div");
    row.className = "assembly-source";
    const reference = start === undefined ? textElement("span", `${messageCount} 条`)
      : jumpLink(`${messageCount} 条 · ${messageNumber(start)}${messageCount > 1 ? "–" + messageNumber(start + messageCount - 1) : ""}`, start, jump);
    row.append(textElement("code", `run ${runId}`), textElement("span", inputPreview), reference);
    list.append(row);
  }
  group.append(list);
}

function toolsView(group: HTMLElement, { detail, messages }: LoadedRequest, jump: Jump) {
  const { tools, toolResults } = detail.assembly.round;
  const names = textElement("p", "本轮声明　");
  names.append(textElement("code", tools.join("、") || "无"));
  group.append(names);
  if (!toolResults.length) return;
  const list = disclosure(`已带入的工具结果 · ${toolResults.length} 条`, toolResults.length <= 3);
  for (const { name, toolCallId, call, result } of toolLinks(toolResults, messages)) {
    const row = document.createElement("div");
    row.className = "assembly-tool";
    row.append(textElement("code", name), textElement("code", toolCallId));
    if (call !== undefined) row.append(jumpLink(`调用 ${messageNumber(call)}`, call, jump));
    if (result !== undefined) row.append(jumpLink(`结果 ${messageNumber(result)}`, result, jump));
    list.append(row);
  }
  group.append(list);
}

export function assemblyView(input: LoadedRequest, jump: Jump): HTMLElement {
  const { initial } = input.detail.assembly;
  const parts = composition(input.detail.assembly, input.messages);
  const content = document.createElement("div");
  content.className = "request-assembly";
  content.append(overview(input, parts, jump), changes(input, jump));
  for (const { kind, label, empty } of contextGroups) {
    const rules = initial.rules.filter(rule => rule.kind === kind);
    const applied = rules.filter(rule => rule.applied).length;
    const summary = kind === "conversation-history" ? `带入 ${initial.historyMessages} 条消息`
      : kind === "tool" ? `已启用 ${applied} 项` : `已加入 ${applied} 项`;
    const group = section(label, summary);
    if (!rules.length) group.append(textElement("p", empty));
    for (const rule of rules) group.append(ruleRow(rule, initial, input.inputCreatedAt));
    if (kind === "system-prompt" && parts?.aligned && parts.system) group.append(jumpLink(applied > 1 ? "查看合并后的系统消息" : "查看系统消息", 0, jump));
    if (kind === "conversation-history") historySources(group, initial.historyRuns, parts, jump);
    if (kind === "tool") toolsView(group, input, jump);
    content.append(group);
  }
  return content;
}
