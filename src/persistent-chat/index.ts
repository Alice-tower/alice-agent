import { ApplicationError } from "../api/application-error.ts";
import { ExecutionSnapshotSchema, PersistentChatDetailSchema, type ExecutionSnapshot, type PersistentChatDetail, type SubmitMessage } from "../api/contracts.ts";
import type { ModelResolver, ProviderMessage } from "../provider/index.ts";
import { RunExecution, type ExecutionOptions } from "../run-execution/index.ts";
import type { PersistentChatStore } from "../storage/index.ts";

const instructions = "你是用户的私人助理。这是与用户持续进行的常驻对话。请用中文简洁回答；需要当前时间时调用 get_backend_time，所有工具操作均发生在后端机器。";

export class PersistentChatService {
  readonly #store: PersistentChatStore;
  readonly #models: ModelResolver;
  readonly #execution: RunExecution<ExecutionSnapshot>;

  constructor(options: ExecutionOptions & { store: PersistentChatStore; models: ModelResolver }) {
    this.#store = options.store;
    this.#models = options.models;
    this.#execution = new RunExecution(options, options.store, ExecutionSnapshotSchema);
    this.#store.interruptRunning();
  }

  detail(): PersistentChatDetail {
    return PersistentChatDetailSchema.parse({ entries: this.#store.entries() });
  }

  submit(input: SubmitMessage): ExecutionSnapshot {
    const existing = this.#store.findRequest(input.requestId);
    if (existing) {
      if (existing.text !== input.text) throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。");
      return ExecutionSnapshotSchema.parse(existing.run);
    }
    if (this.#store.runStatus() !== "idle") throw new ApplicationError(409, "conversation-busy", "常驻对话仍在执行，请等待或停止后再发送。");
    const resolved = this.#models.resolve("default");
    const { provider, policy } = resolved;
    const now = Date.now();
    const messages: ProviderMessage[] = [
      { role: "system", content: instructions },
      ...this.#store.history(),
      { role: "user", content: input.text },
    ];
    const run = this.#store.startRun({
      requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
    }, input.text);
    return this.#execution.start(run, messages, resolved);
  }

  run(id: string) { return this.#execution.run(id); }
  cancel(id: string) { return this.#execution.cancel(id); }
  waitForUpdate(id: string, after: number, signal: AbortSignal) { return this.#execution.waitForUpdate(id, after, signal); }
  stop() { return this.#execution.stop(); }
}
