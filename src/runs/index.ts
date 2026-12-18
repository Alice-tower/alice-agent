import { ApplicationError } from "../api/application-error.ts";
import { RunSchema, RunSubmissionSchema, type RunSnapshot, type RunSubmission } from "../api/contracts.ts";
import type { ScheduledTaskSource } from "../api/scheduled-tasks.ts";
import type { ContextService, InputSourceReader } from "../context/index.ts";
import type { ModelResolver } from "../provider/index.ts";
import { prepareImages, RunExecution, sameImages, type ChatInput, type ExecutionOptions } from "../run-execution/index.ts";
import type { ChatStore } from "../storage/index.ts";

export class RunService {
  readonly #store: ChatStore;
  readonly #models: ModelResolver;
  readonly #context: Pick<ContextService, "prepareRun">;
  readonly #execution: RunExecution<RunSnapshot>;

  constructor(options: ExecutionOptions & { store: ChatStore; models: ModelResolver; context: Pick<ContextService, "prepareRun"> }) {
    this.#store = options.store;
    this.#models = options.models;
    this.#context = options.context;
    this.#execution = new RunExecution(options, options.store, RunSchema);
    this.#store.interruptRunning();
  }

  listConversations() { return this.#store.listConversations(); }
  createConversation() { return this.#store.createConversation(); }
  hasConversation(id: string): boolean { return this.#store.runStatus(id) !== undefined; }
  contextReaders(conversationId: string) {
    return {
      readHistory: () => this.#store.contextHistory(conversationId),
      readPreviousInputAt: () => this.#store.latestInputAt(conversationId),
    };
  }
  conversation(id: string) {
    const conversation = this.#store.conversation(id);
    if (!conversation) throw new ApplicationError(404, "not-found", "对话不存在。");
    return conversation;
  }

  latestRequestUsage(id: string) {
    if (!this.hasConversation(id)) throw new ApplicationError(404, "not-found", "对话不存在。");
    return this.#store.latestRequestUsage(id);
  }

  requestRecords(id: string) {
    if (!this.hasConversation(id)) throw new ApplicationError(404, "not-found", "对话不存在。");
    return this.#store.requestRecords(id);
  }

  requestRecord(id: string, recordId: string) {
    const record = this.#store.requestRecord(id, recordId);
    if (!record) throw new ApplicationError(404, "request-record-not-found", "请求记录已不可用，请刷新后重试。");
    return record;
  }

  findRequest(conversationId: string, requestId: string): RunSnapshot | undefined {
    const existing = this.#store.findRequest(conversationId, requestId);
    return existing && RunSchema.parse(existing.run);
  }

  submit(conversationId: string, input: ChatInput, source?: {
    scheduledTask?: ScheduledTaskSource; readInputSource?: InputSourceReader;
  }): RunSubmission {
    const scheduledTask = source?.scheduledTask;
    const status = this.#store.runStatus(conversationId);
    if (status === undefined) throw new ApplicationError(404, "not-found", "对话不存在。");
    const existing = this.#store.findRequest(conversationId, input.requestId);
    if (existing) {
      if (existing.input.text !== input.text || !sameImages(input.imageIds, existing.images)
        || existing.run.scheduledTask?.runId !== scheduledTask?.runId) {
        throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。");
      }
      const { run, userPrefix, images } = existing;
      return RunSubmissionSchema.parse({ ...run, ...(userPrefix && { userPrefix }), ...(images && { images }) });
    }
    if (status !== "idle") throw new ApplicationError(409, "conversation-busy", "当前对话仍在执行，请等待或取消后再发送。");
    const { images, parts } = prepareImages(input);
    const resolved = this.#models.resolve("chat");
    const { provider, policy } = resolved;
    const now = Date.now();
    const context = this.#context.prepareRun({
      usage: scheduledTask ? "scheduled-task" : "session-chat", userMessage: input.text, userImages: parts, createdAt: now,
      readInputSource: source?.readInputSource,
      ...this.contextReaders(conversationId),
    });
    const { userPrefix } = context;
    const run = this.#store.startRun({
      conversationId, requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
      ...(scheduledTask && { scheduledTask }),
    }, { requestId: input.requestId, text: input.text }, userPrefix, images);
    return { ...this.#execution.start(run, context, resolved), ...(userPrefix && { userPrefix }), ...(images && { images }) };
  }

  run(id: string) { return this.#execution.run(id); }
  cancel(id: string) { return this.#execution.cancel(id); }
  subscribe(id: string, listener: (run: RunSnapshot) => void) { return this.#execution.subscribe(id, listener); }
  waitForUpdate(id: string, after: number, signal: AbortSignal) { return this.#execution.waitForUpdate(id, after, signal); }
  stop() { return this.#execution.stop(); }
}
