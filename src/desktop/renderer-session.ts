import type { BridgeResult } from "./bridge.ts";

export class StaleBackendResponse extends Error {}

/** Shared by connection and chat operations so a previous backend cannot update the workspace. */
export class RendererSession {
  #generation = 0;

  get generation() { return this.#generation; }

  invalidate() { return ++this.#generation; }

  async unwrap<T>(request: Promise<BridgeResult<T>>, generation = this.#generation): Promise<T> {
    const result = await request;
    if (generation !== this.#generation) throw new StaleBackendResponse();
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
}
