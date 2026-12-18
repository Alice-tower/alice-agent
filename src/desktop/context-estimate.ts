import type { composition } from "./request-assembly.ts";
import type { RequestMessage } from "./request-messages.ts";

const doubleWidth = /[\p{Script=Han}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6“”‘’—…]/u;

function weight(text: string) {
  let units = 0;
  for (const character of text) units += doubleWidth.test(character) ? 2 : 1;
  return units;
}

function messageWeight(message: RequestMessage) {
  let units = 0;
  for (const part of message.parts) {
    units += weight(part.compact ?? part.text);
    if (part.tool && message.role === "assistant") units += weight(part.tool.name);
  }
  return units;
}

export function contextBreakdown(
  parts: NonNullable<ReturnType<typeof composition>>, messages: RequestMessage[] | undefined,
  declarations: string[] | undefined, declaredCount: number,
) {
  const rows = [
    { name: "系统提示词", count: parts.system, start: 0 },
    { name: "会话历史", count: parts.history, start: parts.system },
    { name: "本次输入", count: 1, start: parts.input },
    { name: "任务执行", count: parts.execution, start: parts.input + 1 },
    { name: "工具声明", count: declarations?.length ?? declaredCount, start: undefined },
  ];
  const hasImages = messages?.some(message => message.parts.some(part => part.image));
  if (hasImages || !parts.aligned || !messages || !declarations) return { rows, weights: undefined };
  const weights = rows.map(({ start, count }) => start === undefined
    ? declarations.reduce((sum, declaration) => sum + weight(declaration), 0)
    : messages.slice(start, start + count).reduce((sum, message) => sum + messageWeight(message), 0));
  return { rows, weights: weights.some(value => value > 0) ? weights : undefined };
}

// Largest remainders keep both the integer token total and tenths of a percent exact.
export function apportion(weights: number[], total: number): number[] {
  const sum = BigInt(weights.reduce((a, b) => a + b, 0));
  const shares = weights.map((value, index) => {
    const product = BigInt(value) * BigInt(total);
    return { index, whole: Number(product / sum), remainder: Number(product % sum) };
  });
  const result = shares.map(share => share.whole);
  const left = total - result.reduce((a, b) => a + b, 0);
  for (const share of shares.sort((a, b) => b.remainder - a.remainder).slice(0, left)) {
    result[share.index] = share.whole + 1;
  }
  return result;
}
