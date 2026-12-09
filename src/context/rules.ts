import type { ContextToolRegistration, InputSourceReader } from "./index.ts";
import type { JsonObject } from "../provider/index.ts";

interface RuleMetadata {
  id: string;
  displayName: string;
  sortOrder: number;
}

interface PrefixRuleInput {
  createdAt: number;
  readInputSource?: InputSourceReader;
}

type RunContextRule = RuleMetadata & (
  | { kind: "system-prompt"; defaultValue: boolean; systemSection(tools: readonly ContextToolRegistration[]): string }
  | { kind: "conversation-history"; defaultValue: boolean }
  | { kind: "user-prefix"; defaultValue: boolean | 0 | 1 | 2 | 3 | 4; data(input: PrefixRuleInput): JsonObject | undefined }
);

export const runContextRules: readonly RunContextRule[] = [{
  id: "rule.system-prompt",
  kind: "system-prompt",
  displayName: "基础系统提示",
  sortOrder: -20,
  defaultValue: true,
  systemSection: () => "你是用户的私人助理。请用中文简洁回答。",
}, {
  id: "rule.history",
  kind: "conversation-history",
  displayName: "会话历史",
  sortOrder: -10,
  defaultValue: true,
}, {
  id: "rule.tool-instructions",
  kind: "system-prompt",
  displayName: "工具使用说明",
  sortOrder: 0,
  defaultValue: true,
  systemSection: tools => tools.length === 0 ? "" :
    tools.map(tool => tool.systemSection ?? "").join("") + "所有工具操作均发生在后端机器。",
}, {
  id: "rule.input-source",
  kind: "user-prefix",
  displayName: "输入来源",
  sortOrder: 0,
  defaultValue: true,
  data: ({ readInputSource }) => readInputSource?.(),
}, {
  id: "rule.message-time",
  kind: "user-prefix",
  displayName: "消息时间",
  sortOrder: 10,
  defaultValue: 0,
  data: ({ createdAt }) => ({ timestamp: new Date(createdAt).toISOString() }),
}];
