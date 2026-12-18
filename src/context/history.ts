import type { ContextAssembly, HistoryImageCounts, HistorySettings, ImageInfo } from "../api/contracts.ts";
import type { InputPart, ProviderMessage } from "../provider/index.ts";

export interface ContextHistory {
  messages: ProviderMessage[];
  runs: ContextAssembly["historyRuns"];
  attachments?: { messageIndex: number; runIndex: number; text: string; images: ImageInfo[] }[];
}

export type ReadHistoryImage = (id: string) => Promise<Buffer | undefined>;
export const defaultHistory: Readonly<HistorySettings> = { enabled: true, userImages: 3, toolImages: 1 };

export async function resolveHistory(history: ContextHistory, settings: HistorySettings, read: ReadHistoryImage | undefined,
  request?: { signal: AbortSignal; addFile(bytes: number): void }) {
  const messages = [...history.messages];
  const counts: HistoryImageCounts = { full: 0, placeholders: 0, missing: 0 };
  const images: ImageInfo[] = [];
  for (const { messageIndex, runIndex, text, images: refs } of history.attachments ?? []) {
    const message = messages[messageIndex];
    if (message?.role !== "tool" && message?.role !== "user") throw new Error("Invalid history image owner.");
    const policy = message.role === "tool" ? settings.toolImages : settings.userImages;
    const keep = policy === "all" || (typeof policy === "number" && history.runs.length - runIndex <= policy);
    const parts: InputPart[] = text ? [{ type: "text", text }] : [];
    for (const ref of refs) {
      request?.signal.throwIfAborted();
      const bytes = keep && read ? await read(ref.id) : undefined;
      request?.signal.throwIfAborted();
      if (bytes) {
        counts.full++;
        if (request) {
          request.addFile(bytes.length);
          parts.push({ type: "image", mimeType: ref.mimeType, data: bytes.toString("base64") });
          continue;
        }
        images.push(ref);
      } else {
        counts.placeholders++;
        if (keep) counts.missing++;
      }
      const status = bytes ? "完整图片" : keep ? "文件不可用" : "内容已省略";
      parts.push({ type: "text", text: `[历史图片 ${ref.id}，${ref.width}×${ref.height}，${status}]` });
    }
    const content = parts.every(part => part.type === "text") ? parts.map(part => part.text).join("\n") : parts;
    messages[messageIndex] = { ...message, content };
  }
  return { messages, counts, images };
}
