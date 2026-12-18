import { ApplicationError } from "../api/application-error.ts";
import type { ContextAssembly, ImageInfo, SubmitMessage } from "../api/contracts.ts";
import type { ImagePart, ImageRequestSize, ProviderMessage } from "../provider/index.ts";

export interface ChatInput extends SubmitMessage {
  loadedImages?: { info: ImageInfo; bytes: Buffer }[];
}

export function sameImages(ids: string[] = [], images: ImageInfo[] = []) {
  return ids.length === images.length && images.every((image, index) => image.id === ids[index]);
}

// The store and submit response receive metadata only. Inline bytes live in the current task.
export function prepareImages(input: ChatInput) {
  const images = input.loadedImages?.map(image => image.info);
  if (!sameImages(input.imageIds, images)) {
    throw new ApplicationError(400, "invalid-images", "图片引用与上传内容不一致。");
  }
  const parts = input.loadedImages?.map(({ info, bytes }): ImagePart => ({
    type: "image", mimeType: info.mimeType, data: bytes.toString("base64"),
  }));
  return { images, parts };
}

export type LoadHistory = (signal: AbortSignal, addFile: (bytes: number) => void) =>
  Promise<{ messages: ProviderMessage[]; assembly: ContextAssembly }>;
export const historyTimeout = Symbol("history-timeout");

// File reads may outlive the task. Stop waiting on abort and give the runtime
// only the time left after building the initial messages.
export async function loadHistoryWithinBudget(load: LoadHistory, size: ImageRequestSize, controller: AbortController, deadline: number) {
  const { signal } = controller;
  const expire = () => controller.abort(historyTimeout);
  const remaining = () => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) expire();
    signal.throwIfAborted();
    return ms;
  };
  const timer = setTimeout(expire, remaining()).unref();
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const history = await Promise.race([load(signal, bytes => size.addFile(bytes)), stopped.promise]);
    return { ...history, timeoutMs: remaining() };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}
