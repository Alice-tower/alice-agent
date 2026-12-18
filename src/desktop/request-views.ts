import type { ModelRequestDetail } from "../api/contracts.ts";
import type { DesktopBridge } from "./bridge.ts";
import { modelParameterSummary } from "./model-parameters.ts";
import { roleLabel, type RequestMessage } from "./request-messages.ts";
import { button, copyButton, textElement } from "./request-ui.ts";

export function overview(detail: ModelRequestDetail): HTMLElement {
  const { policy } = detail.assembly;
  const facts = document.createElement("dl");
  facts.className = "request-facts";
  for (const [label, value] of [
    ["模型策略", policy.name],
    ["供应商", policy.providerName],
    ["生成参数", modelParameterSummary(policy.parameters)],
    ["请求地址", `${detail.request.method} ${detail.request.url}`],
  ] as const) {
    const row = document.createElement("div");
    row.append(textElement("dt", label), textElement("dd", value));
    facts.append(row);
  }
  return facts;
}

function messageRow(bridge: DesktopBridge, message: RequestMessage, index: number, added: boolean) {
  const row = document.createElement("article");
  row.className = "request-message";
  row.dataset.added = String(added);
  const details = document.createElement("details");
  details.open = true;
  const summary = document.createElement("summary");
  const name = textElement("strong", roleLabel(message.role));
  const number = textElement("span", String(index + 1).padStart(2, "0"));
  summary.append(number, name);
  if (message.protocolRole) summary.append(textElement("small", `协议角色 ${message.protocolRole}`));
  if (added) summary.append(textElement("small", "本轮新增"));
  details.append(summary);
  for (const part of message.parts) {
    if (part.label) details.append(textElement("h4", part.label));
    details.append(textElement("pre", part.text));
  }
  const text = message.parts.map(part => part.label ? `${part.label}\n${part.text}` : part.text).join("\n\n");
  row.append(details, copyButton(bridge, "复制", text));
  return row;
}

export function messagesView(
  bridge: DesktopBridge, pane: HTMLElement, messages: RequestMessage[] | undefined, start: number | undefined,
  note: string, onlyAdded: boolean, onFilter: (checked: boolean) => void,
) {
  const list = document.createElement("div");
  list.className = "request-messages";
  if (!messages?.length) {
    list.append(textElement("p", messages ? "本轮没有消息。" : "无法解析消息格式，请查看「原始 JSON」。"));
    return list;
  }
  const toolbar = document.createElement("div");
  toolbar.className = "request-toolbar";
  const count = start === undefined ? "" : ` · 新增 ${messages.length - start} 条`;
  toolbar.append(textElement("span", `共 ${messages.length} 条${count}`));
  if (start !== undefined) {
    const label = document.createElement("label");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = onlyAdded;
    list.classList.toggle("only-added", check.checked);
    check.addEventListener("change", () => {
      list.classList.toggle("only-added", check.checked);
      list.scrollTop = 0;
      onFilter(check.checked);
    });
    label.append(check, "仅看本轮新增");
    toolbar.append(label);
    if (start === messages.length) list.append(textElement("p", "本轮没有新增消息。"));
  }
  const expand = button("全部展开", () => { for (const item of list.querySelectorAll("details")) item.open = true; });
  const fold = button("全部收起", () => { for (const item of list.querySelectorAll("details")) item.open = false; });
  toolbar.append(expand, fold);
  pane.append(toolbar);
  if (note) list.append(textElement("p", note));
  for (const [index, message] of messages.entries()) {
    list.append(messageRow(bridge, message, index, start !== undefined && index >= start));
  }
  return list;
}
