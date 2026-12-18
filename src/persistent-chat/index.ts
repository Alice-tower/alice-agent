import { ApplicationError } from "../api/application-error.ts";
import { ExecutionSnapshotSchema, PersistentChatDetailSchema, PersistentChatSubmissionSchema, type ExecutionSnapshot, type PersistentChatDetail, type PersistentChatSubmission } from "../api/contracts.ts";
import type { ScheduledTaskSource } from "../api/scheduled-tasks.ts";
import type { ContextService, InputSourceReader } from "../context/index.ts";
import type { ModelResolver } from "../provider/index.ts";
import { prepareImages, RunExecution, sameImages, type ChatInput, type ExecutionOptions } from "../run-execution/index.ts";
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

  contextReaders() {
    return {
      readHistory: () => this.#store.contextHistory(),
      readPreviousInputAt: () => this.#store.latestInputAt(),
    };
  }

  findRequest(requestId: string): ExecutionSnapshot | undefined {
    const existing = this.#store.findRequest(requestId);
    return existing && ExecutionSnapshotSchema.parse(existing.run);
  }

  submit(input: ChatInput, source?: {
    scheduledTask?: ScheduledTaskSource; readInputSource?: InputSourceReader;
  }): PersistentChatSubmission {
    const scheduledTask = source?.scheduledTask;
    const existing = this.#store.findRequest(input.requestId);
    if (existing) {
      if (existing.text !== input.text || !sameImages(input.imageIds, existing.images)
        || existing.run.scheduledTask?.runId !== scheduledTask?.runId) {
        throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。");
      }
      const { run, userPrefix, images } = existing;
      return PersistentChatSubmissionSchema.parse({ ...run, ...(userPrefix && { userPrefix }), ...(images && { images }) });
    }
    if (this.#store.runStatus() !== "idle") throw new ApplicationError(409, "conversation-busy", "常驻对话仍在执行，请等待或停止后再发送。");
    const { images, parts } = prepareImages(input);
    const resolved = this.#models.resolve("persistent-chat");
    const { provider, policy } = resolved;
    const now = Date.now();
    const context = this.#context.prepareRun({
      usage: scheduledTask ? "scheduled-task" : "persistent-chat", userMessage: input.text, userImages: parts, createdAt: now,
      readInputSource: source?.readInputSource,
      ...this.contextReaders(),
    });
    const { userPrefix } = context;
    const run = this.#store.startRun({
      requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
      ...(scheduledTask && { scheduledTask }),
    }, input.text, userPrefix, images);
    return { ...this.#execution.start(run, context, resolved), ...(userPrefix && { userPrefix }), ...(images && { images }) };
  }

  latestRequestUsage() { return this.#store.latestRequestUsage(); }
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
