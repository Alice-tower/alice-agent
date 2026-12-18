import { isRunActive, type ExecutionSnapshot } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import type { ChatImages } from "./chat-images.ts";
import { disclosure, message, messageLabel } from "./chat-message.ts";
import { reconcileChildren, reuseChild } from "./dom-reconcile.ts";
import { renderMarkdown } from "./markdown.ts";
import { runUsageDetails } from "./token-usage.ts";

const statusLabels: Record<ExecutionSnapshot["status"], string> = {
  running: "正在处理", cancelling: "正在停止…", completed: "已完成", failed: "执行失败", cancelled: "已停止", limited: "已达到执行上限", interrupted: "后端重启，任务已中断",
};

function toolName(name: string) {
  if (name === "view_image") return "查看图片";
  return name === "get_backend_time" ? "读取后端时间" : name;
}

function runStatus(run: ExecutionSnapshot) {
  if (run.status !== "running") return statusLabels[run.status];
  if (run.activity?.type === "thinking") return "思考中…";
  if (run.activity?.type === "tool") return `正在使用工具：${toolName(run.activity.name)}…`;
  return "正在处理…";
}

type ToolContent = Extract<ExecutionSnapshot["content"][number], { type: "tool" }>;
const toolStatusLabels = { running: "进行中", completed: "完成", failed: "失败", skipped: "已取消，未执行", unknown: "结果未知" };

function toolMetadata(tool: ToolContent) {
  const details = document.createElement("dl"); details.className = "tool-metadata";
  const times = [["登记时间", tool.registeredAt], ["开始时间", tool.startedAt], ["结束时间", tool.finishedAt]] as const;
  for (const [label, timestamp] of times) {
    if (timestamp === undefined) continue;
    const date = new Date(timestamp);
    const iso = date.toJSON();
    if (iso === null) continue;
    const term = document.createElement("dt"); term.textContent = label;
    const description = document.createElement("dd");
    const time = document.createElement("time"); time.dateTime = iso; time.textContent = date.toLocaleString("zh-CN");
    description.append(time); details.append(term, description);
  }
  if (tool.arguments) {
    const term = document.createElement("dt"); term.textContent = "参数";
    const description = document.createElement("dd");
    const args = document.createElement("pre"); args.textContent = tool.arguments;
    description.append(args); details.append(term, description);
  }
  return details;
}

function toolSection(tool: ToolContent, key: string, gallery: ChatImages) {
  const unknown = tool.status === "unknown";
  const section = disclosure(key, tool.status === "running" || unknown); section.className = "tool-section run-activity";
  const summary = document.createElement("summary");
  const name = toolName(tool.name);
  const status = toolStatusLabels[tool.status];
  summary.textContent = unknown || tool.status === "skipped" ? `${name} · ${status}` : "工具活动 · 1";
  if (unknown) {
    const warning = document.createElement("span"); warning.className = "tool-warning";
    warning.textContent = "请先核对实际结果，再决定下一步。";
    summary.append(warning);
  }

  const card = document.createElement("div"); card.className = `tool-card ${tool.status}`;
  const title = document.createElement("strong"); title.textContent = name;
  const state = document.createElement("span"); state.textContent = status;
  const row = document.createElement("div"); row.className = "tool-heading"; row.append(title, state); card.append(row);
  if (unknown) card.append(toolMetadata(tool));
  if (tool.output) { const output = document.createElement("pre"); output.textContent = tool.output; card.append(output); }
  if (tool.image) card.append(gallery.row([tool.image]));
  section.append(summary, card);
  return section;
}

function displayRunContent(content: ExecutionSnapshot["content"]): ExecutionSnapshot["content"] {
  const blocks: ExecutionSnapshot["content"] = [];
  for (const [index, part] of content.entries()) {
    const previous = content[index - 1];
    const block = blocks.at(-1);
    // Consecutive parts of the same kind form one Markdown document within a model message.
    if (part.type !== "tool" && previous?.type === part.type && block?.type === part.type
      && part.turn === previous.turn && part.index === previous.index + 1 && part.incomplete === previous.incomplete) {
      block.text += part.text;
    } else blocks.push({ ...part });
  }
  return blocks;
}

export function assistantMessage(parent: HTMLElement, run: ExecutionSnapshot, bridge: DesktopBridge, gallery: ChatImages) {
  const article = reuseChild(parent, `assistant:${run.id}`, run.id, () => message("assistant"));
  const createdAt = run.messageCreatedAt ?? run.finishedAt;
  const children = [reuseChild(article, "label", String(createdAt), () => messageLabel("Alice", createdAt))];
  let toolIndex = 0;
  for (const part of displayRunContent(run.content)) {
    if (part.type === "text") {
      if (!part.text) continue;
      children.push(reuseChild(article, `text:${part.turn}:${part.index}`, JSON.stringify(part), () => {
        const body = renderMarkdown(part.text, bridge); body.classList.add("message-body");
        if (part.incomplete) {
          body.dataset.incomplete = "true";
          const label = document.createElement("div"); label.className = "run-notice"; label.textContent = "以下内容未完成";
          body.prepend(label);
        }
        return body;
      }));
    } else if (part.type === "reasoning") {
      if (!part.text) continue;
      children.push(reuseChild(article, `reasoning:${part.turn}:${part.index}`, JSON.stringify(part), () => {
        const thinking = disclosure(`${run.id}:reasoning:${part.turn}:${part.index}`); thinking.className = "reasoning run-activity";
        const summary = document.createElement("summary"); summary.textContent = part.incomplete ? "思考过程（未完成）" : "思考过程";
        thinking.append(summary, renderMarkdown(part.text, bridge));
        return thinking;
      }));
    } else {
      const key = `tool:${toolIndex++}`;
      children.push(reuseChild(article, key, JSON.stringify(part), () => toolSection(part, `${run.id}:${key}`, gallery)));
    }
  }
  if (isRunActive(run.status)) {
    children.push(reuseChild(article, "progress", runStatus(run), () => {
      const pending = document.createElement("div"); pending.className = "run-progress"; pending.textContent = runStatus(run); return pending;
    }));
  } else if (run.status !== "completed") {
    const text = `${statusLabels[run.status]}${run.error?.message ? `：${run.error.message}` : ""}`;
    children.push(reuseChild(article, "notice", text, () => {
      const notice = document.createElement("p"); notice.className = "run-notice"; notice.textContent = text;
      return notice;
    }));
  }
  const { usage, createdAt: startedAt, firstOutputAt, finishedAt } = run;
  if (usage && !isRunActive(run.status)) {
    children.push(reuseChild(article, "usage", JSON.stringify([usage, run.status, startedAt, firstOutputAt, finishedAt]),
      () => runUsageDetails(run, usage)));
  }
  reconcileChildren(article, children);
  return article;
}
