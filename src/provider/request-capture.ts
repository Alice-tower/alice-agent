import type { RequestOptions } from "./contracts.ts";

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
  observer({ method: init.method ?? request?.method ?? "POST", url: url.href, body: init.body });
}
