import { ApplicationError } from "../api/application-error.ts";
import { ExecutionSnapshotSchema, PersistentChatDetailSchema, type ExecutionSnapshot, type PersistentChatDetail, type SubmitMessage } from "../api/contracts.ts";
import type { ContextService } from "../context/index.ts";
import type { ModelResolver } from "../provider/index.ts";
import { RunExecution, type ExecutionOptions } from "../run-execution/index.ts";
import type { PersistentChatStore } from "../storage/index.ts";

export class PersistentChatService {
  readonly #store: PersistentChatStore;
  readonly #models: ModelResolver;
  readonly #context: Pick<ContextService, "prepareRun">;
  readonly #execution: RunExecution<ExecutionSnapshot>;

  constructor(options: ExecutionOptions & { store: PersistentChatStore; models: ModelResolver; context: Pick<ContextService, "prepareRun"> }) {
    this.#store = options.store;
    this.#models = options.models;
    this.#context = options.context;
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
    const resolved = this.#models.resolve("persistent-chat");
    const { provider, policy } = resolved;
    const now = Date.now();
    const context = this.#context.prepareRun({
      usage: "persistent-chat", userMessage: input.text, createdAt: now,
      readHistory: () => this.#store.contextHistory(),
      readPreviousInputAt: () => this.#store.latestInputAt(),
    });
    const run = this.#store.startRun({
      requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
    }, input.text, context.userPrefix);
    return this.#execution.start(run, context, resolved);
  }

  requestRecords() { return this.#store.requestRecords(); }
  requestRecord(id: string) {
    const record = this.#store.requestRecord(id);
    if (!record) throw new ApplicationError(404, "request-record-not-found", "请求记录已不可用，请刷新后重试。");
    return record;
  }

  run(id: string) { return this.#execution.run(id); }
  cancel(id: string) { return this.#execution.cancel(id); }
  waitForUpdate(id: string, after: number, signal: AbortSignal) { return this.#execution.waitForUpdate(id, after, signal); }
  stop() { return this.#execution.stop(); }
}
