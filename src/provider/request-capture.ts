import { createHash } from "node:crypto";
import type { RequestOptions } from "./contracts.ts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep message comparisons sensitive to different images without retaining their bytes.
function omitted(data: string): string {
  return `[image omitted, sha256=${createHash("sha256").update(data, "base64").digest("hex")}]`;
}

function recordBody(body: string): string {
  if (!body.includes('"image_url"') && !body.includes('"inlineData"')) return body;
  const payload: unknown = JSON.parse(body);
  if (!object(payload)) return body;
  const messages = payload.messages ?? payload.contents;
  if (!Array.isArray(messages)) return body;

  // Only visit the protocol's content slots. Tool schemas and arguments may contain the same keys.
  for (const message of messages) {
    if (!object(message)) continue;
    const parts = message.content ?? message.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!object(part)) continue;
      if (part.type === "image_url" && object(part.image_url)) {
        const url = part.image_url.url;
        if (typeof url === "string" && url.startsWith("data:image/")) {
          const start = url.indexOf(",") + 1;
          part.image_url.url = url.slice(0, start) + omitted(url.slice(start));
        }
      }
      const media = object(part.functionResponse) ? part.functionResponse.parts : [part];
      if (!Array.isArray(media)) continue;
      for (const item of media) {
        if (object(item) && object(item.inlineData) && typeof item.inlineData.data === "string") {
          item.inlineData.data = omitted(item.inlineData.data);
        }
      }
    }
  }
  return JSON.stringify(payload);
}

export function captureModelRequest(observer: RequestOptions["onHttpRequest"], input: RequestInfo | URL, init?: RequestInit): void {
  const request = input instanceof Request ? input : undefined;
  if (!observer || (init?.signal ?? request?.signal)?.aborted) return;
  if (typeof init?.body !== "string") {
    console.error("Model request could not be recorded: expected a serialized JSON body.");
    return;
  }
  const endpoint = new URL(request?.url ?? String(input));
  const url = new URL(`${endpoint.origin}${endpoint.pathname}`);
  if (endpoint.searchParams.get("alt") === "sse") url.searchParams.set("alt", "sse");
  observer({ method: init.method ?? request?.method ?? "POST", url: url.href, body: recordBody(init.body) });
}
