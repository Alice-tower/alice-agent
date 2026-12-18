import type { ContextAssembly, ModelRequestSummary } from "../api/contracts.ts";
import { contextGroups } from "./context-directory.ts";
import { apportion, contextBreakdown } from "./context-estimate.ts";
import { byInterval, composition, duration, ruleDecision, toolLinks, type LoadedRequest, type Rule } from "./request-assembly.ts";
import { historyCounts, historyPolicy } from "./history-settings.ts";
import { roleLabel } from "./request-messages.ts";
import { button, textElement } from "./request-ui.ts";
import { renderRequestUsage } from "./token-usage.ts";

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

function overview({ detail, messages, declarations }: LoadedRequest, parts: Breakdown, jump: Jump, showTools: () => void) {
  const { messageRoles, tools } = detail.assembly.round;
  const total = messageRoles.length;
  const sent = messages && messages.length !== total ? ` · 实际发送 ${messages.length} 条` : "";
  const group = section("上下文构成", `组装 ${total} 条消息${sent}`);
  if (!parts) {
    group.append(textElement("p", "无法从快照确认各部分的消息范围。"));
    return { group };
  }
  const { rows, weights } = contextBreakdown(parts, messages, declarations, tools.length);
  const shares = weights && apportion(weights, 1000);
  const table = document.createElement("table");
  table.className = "assembly-breakdown";
  const head = table.createTHead().insertRow();
  const body = table.createTBody();
  for (const label of weights ? ["构成部分", "数量", "估算 Token", "输入占比"] : ["构成部分", "数量"]) {
    head.append(textElement("th", label));
  }
  if (weights) {
    const bar = document.createElement("div");
    bar.className = "assembly-bar";
    bar.setAttribute("aria-hidden", "true");
    for (const weight of weights) {
      const segment = document.createElement("span");
      segment.style.flexGrow = String(weight);
      bar.append(segment);
    }
    group.append(bar);
  }
  const cells: HTMLTableCellElement[] = [];
  for (const [i, { name, count, start }] of rows.entries()) {
    const row = body.insertRow();
    const label = document.createElement("th");
    label.scope = "row";
    if (start === undefined && count) {
      const link = button(name, showTools);
      link.className = "assembly-link";
      link.title = "查看本轮可用工具";
      label.append(link);
    } else if (start !== undefined && parts.aligned && count) {
      label.append(jumpLink(name, start, jump));
    } else label.append(name);
    row.append(label);
    row.insertCell().textContent = `${count} ${start === undefined ? "个" : "条"}`;
    const share = shares?.[i];
    if (share !== undefined) {
      cells.push(row.insertCell());
      row.insertCell().textContent = `${share / 10}%`;
    }
  }
  group.append(table);
  if (!weights) {
    const hasImages = messages?.some(message => message.parts.some(part => part.image));
    group.append(textElement("p", hasImages ? "请求含图片，仅显示数量。Token 用量以供应商上报为准。"
      : !parts.aligned
      ? "实际发送的消息无法与组装快照一一对应，仅显示数量。"
      : "请求内容不足以估算输入占比，仅显示数量。"));
    return { group };
  }
  const foot = table.createTFoot().insertRow();
  const sum = textElement("th", "合计");
  sum.colSpan = 2;
  foot.append(sum);
  const totalCell = foot.insertCell();
  foot.insertCell().textContent = "100%";
  const note = document.createElement("p");
  note.className = "assembly-estimate-note";
  group.append(note);
  const update = (inputTokens: number | null) => {
    const amounts = inputTokens === null ? undefined : apportion(weights, inputTokens);
    for (const [index, cell] of cells.entries()) {
      const value = amounts?.[index];
      cell.textContent = value === undefined ? "—" : value === 0 ? "0" : `≈ ${value.toLocaleString("zh-CN")}`;
    }
    totalCell.textContent = inputTokens?.toLocaleString("zh-CN") ?? "—";
    const basis = inputTokens === null ? "未获取到输入用量，仅估算占比。" : "按字符权重分摊本轮输入 Token。";
    note.textContent = basis + "汉字和全角标点权重为 2，其余字符为 1。";
  };
  return { group, update };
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

export function assemblyView(input: LoadedRequest, jump: Jump) {
  const { initial } = input.detail.assembly;
  const parts = composition(input.detail.assembly, input.messages);
  const content = document.createElement("div");
  content.className = "request-assembly";
  const usage = section("本轮用量", `第 ${input.detail.turn} 轮`);
  const metrics = document.createElement("div");
  metrics.id = "request-usage";
  usage.append(metrics);
  let tools: HTMLElement | undefined;
  const breakdown = overview(input, parts, jump, () => {
    tools?.focus({ preventScroll: true });
    tools?.scrollIntoView({ block: "start" });
  });
  content.append(usage, breakdown.group, changes(input, jump));
  for (const { kind, label, empty } of contextGroups) {
    const rules = initial.rules.filter(rule => rule.kind === kind);
    const applied = rules.filter(rule => rule.applied).length;
    const summary = kind === "conversation-history" ? `带入 ${initial.historyMessages} 条消息`
      : kind === "tool" ? `已启用 ${applied} 项` : `已加入 ${applied} 项`;
    const group = section(label, summary);
    if (!rules.length) group.append(textElement("p", empty));
    for (const rule of rules) group.append(ruleRow(rule, initial, input.inputCreatedAt));
    if (kind === "system-prompt" && parts?.aligned && parts.system) group.append(jumpLink(applied > 1 ? "查看合并后的系统消息" : "查看系统消息", 0, jump));
    if (kind === "conversation-history") {
      if (initial.history?.enabled) {
        const { userImages, toolImages, imageCounts } = initial.history;
        group.append(textElement("p", `用户图片 · ${historyPolicy(userImages)}　工具图片 · ${historyPolicy(toolImages)}`),
          textElement("p", historyCounts(imageCounts)));
      }
      historySources(group, initial.historyRuns, parts, jump);
    }
    if (kind === "tool") {
      tools = group;
      tools.tabIndex = -1;
      toolsView(group, input, jump);
    }
    content.append(group);
  }
  return {
    scroll: content,
    updateUsage(request: ModelRequestSummary, previous?: ModelRequestSummary) {
      renderRequestUsage(metrics, request, previous);
      breakdown.update?.(request.inputTokens);
    },
  };
}
