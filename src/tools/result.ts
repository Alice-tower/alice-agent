import type { RuntimeToolResult } from "../runtime/index.ts";

export function textToolResult(text: string): RuntimeToolResult {
  return { content: [{ type: "text", text }] };
}
