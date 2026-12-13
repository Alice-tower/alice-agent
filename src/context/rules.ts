import type { InputSourceReader } from "./index.ts";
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
  | { kind: "conversation-history"; defaultValue: boolean }
  | { kind: "user-prefix"; defaultValue: boolean | 0 | 1 | 2 | 3 | 4; data(input: PrefixRuleInput): JsonObject | undefined }
);

export const runContextRules: readonly RunContextRule[] = [{
  id: "rule.history",
  kind: "conversation-history",
  displayName: "会话历史",
  sortOrder: -10,
  defaultValue: true,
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
