import type { ContextToolRegistration, ContextUsage } from "./index.ts";
import type { JsonObject } from "../provider/index.ts";

interface RuleMetadata {
  id: string;
  displayName: string;
  description: string;
  sortOrder: number;
}

interface SystemRuleInput {
  usage: ContextUsage;
  tools: readonly ContextToolRegistration[];
}

type RunContextRule = RuleMetadata & (
  | { kind: "system-prompt"; defaultValue: boolean; systemSection(input: SystemRuleInput): string }
  | { kind: "conversation-history"; defaultValue: boolean }
  | { kind: "user-prefix"; defaultValue: 0 | 1 | 2 | 3 | 4; data(createdAt: number): JsonObject }
);

const assistantRole = "你是用户的私人助理。";
const persistentChat = "这是与用户持续进行的常驻对话。";
const replyStyle = "请用中文简洁回答。";

export const runContextRules: readonly RunContextRule[] = [{
  id: "rule.system-prompt",
  kind: "system-prompt",
  displayName: "基础系统提示",
  description: `${assistantRole}${replyStyle}常驻对话还会附带「${persistentChat}」`,
  sortOrder: -20,
  defaultValue: true,
  systemSection: ({ usage }) => assistantRole + (usage === "persistent-chat" ? persistentChat : "") + replyStyle,
}, {
  id: "rule.history",
  kind: "conversation-history",
  displayName: "会话历史",
  description: "带上本会话已完成的用户消息、助手回复及工具往返。关闭后，历史仍可在对话中查看。",
  sortOrder: -10,
  defaultValue: true,
}, {
  id: "rule.tool-instructions",
  kind: "system-prompt",
  displayName: "工具使用说明",
  description: "向模型提示已选工具的用法，并说明工具在后端机器执行。可用工具仍由下方勾选决定。",
  sortOrder: 0,
  defaultValue: true,
  systemSection: ({ tools }) => tools.length === 0 ? "" :
    tools.map(tool => tool.systemSection ?? "").join("") + "所有工具操作均发生在后端机器。",
}, {
  id: "rule.message-time",
  kind: "user-prefix",
  displayName: "消息时间",
  description: "带入消息的 UTC 时间。临时用于本次任务，永久会随消息回放。按间隔注入时，以本会话上一条触发任务的消息为准。",
  sortOrder: 10,
  defaultValue: 0,
  data: createdAt => ({ timestamp: new Date(createdAt).toISOString() }),
}];
