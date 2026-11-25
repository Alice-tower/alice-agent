import { ApplicationError } from "../api/application-error.ts";
import { RunSchema, type RunSnapshot, type SubmitMessage } from "../api/contracts.ts";
import type { ModelResolver, ProviderMessage } from "../provider/index.ts";
import { RunExecution, type ExecutionOptions } from "../run-execution/index.ts";
import type { ChatStore } from "../storage/index.ts";

const instructions = "你是用户的私人助理。请用中文简洁回答；需要当前时间时调用 get_backend_time，所有工具操作均发生在后端机器。";

export class RunService {
  readonly #store: ChatStore;
  readonly #models: ModelResolver;
  readonly #execution: RunExecution<RunSnapshot>;

  constructor(options: ExecutionOptions & { store: ChatStore; models: ModelResolver }) {
    this.#store = options.store;
    this.#models = options.models;
    this.#execution = new RunExecution(options, options.store, RunSchema);
    this.#store.interruptRunning();
  }

  listConversations() { return this.#store.listConversations(); }
  createConversation() { return this.#store.createConversation(); }
  conversation(id: string) {
    const conversation = this.#store.conversation(id);
    if (!conversation) throw new ApplicationError(404, "not-found", "对话不存在。");
    return conversation;
  }

  submit(conversationId: string, input: SubmitMessage): RunSnapshot {
    const status = this.#store.runStatus(conversationId);
    if (status === undefined) throw new ApplicationError(404, "not-found", "对话不存在。");
    const existing = this.#store.findRequest(conversationId, input.requestId);
    if (existing) {
      if (existing.input.text !== input.text) throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。");
      return RunSchema.parse(existing.run);
    }
    if (status !== "idle") throw new ApplicationError(409, "conversation-busy", "当前对话仍在执行，请等待或取消后再发送。");
    const resolved = this.#models.resolve("chat");
    const { provider, policy } = resolved;
    const now = Date.now();
    const messages: ProviderMessage[] = [
      { role: "system", content: instructions },
      ...this.#store.history(conversationId),
      { role: "user", content: input.text },
    ];
    const run = this.#store.startRun({
      conversationId, requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
    }, input);
    return this.#execution.start(run, messages, resolved);
  }

  run(id: string) { return this.#execution.run(id); }
  cancel(id: string) { return this.#execution.cancel(id); }
  subscribe(id: string, listener: (run: RunSnapshot) => void) { return this.#execution.subscribe(id, listener); }
  waitForUpdate(id: string, after: number, signal: AbortSignal) { return this.#execution.waitForUpdate(id, after, signal); }
  stop() { return this.#execution.stop(); }
}
