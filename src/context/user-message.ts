import type { JsonObject } from "../provider/index.ts";

export interface UserMessagePrefixPart {
  ruleId: string;
  position: number;
  data: JsonObject;
}

export interface UserMessagePrefix {
  temporary: UserMessagePrefixPart[];
  permanent: UserMessagePrefixPart[];
}

export function formatUserMessage(original: string, parts: readonly UserMessagePrefixPart[]): string {
  const fields = parts.toSorted((a, b) => a.position - b.position).flatMap(part => Object.entries(part.data));
  if (!fields.length) return original;
  return `【系统注入】\n${JSON.stringify(Object.fromEntries(fields))}\n\n【主人的话】\n${original}`;
}
