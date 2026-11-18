import { randomUUID } from "node:crypto";
import { RunSchema, type RunSnapshot, type SubmitMessage } from "../api/contracts.ts";
import { ProviderError, type ModelResolver, type ProviderMessage } from "../provider/index.ts";
import type { AgentRuntime, RuntimeTool } from "../runtime/index.ts";
import type { ChatStore, RunRecord } from "../storage/index.ts";

export class ApplicationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export class RunService {
  readonly #active = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  readonly #listeners = new Map<string, Set<(run: RunSnapshot) => void>>();
  readonly #store: ChatStore;
  readonly #models: ModelResolver;
  readonly #runtime: AgentRuntime;
  readonly #tools: RuntimeTool[];
  readonly #limits: { maxTurns: number; timeoutMs: number };

  constructor(options: { store: ChatStore; models: ModelResolver; runtime: AgentRuntime; tools: RuntimeTool[]; limits?: { maxTurns: number; timeoutMs: number } }) {
    this.#store = options.store; this.#models = options.models; this.#runtime = options.runtime; this.#tools = options.tools;
    this.#limits = options.limits ?? { maxTurns: 8, timeoutMs: 180_000 };
    this.#store.interruptRunning();
  }

  listConversations() { return this.#store.listConversations(); }
  createConversation() { return this.#store.createConversation(); }
  conversation(id: string) {
    const conversation = this.#store.conversation(id);
    if (!conversation) throw new ApplicationError(404, "not-found", "对话不存在。");
    return conversation;
  }
  run(id: string) {
    const run = this.#store.run(id);
    if (!run) throw new ApplicationError(404, "not-found", "执行任务不存在。");
    return RunSchema.parse(run);
  }

  submit(conversationId: string, input: SubmitMessage): RunSnapshot {
    const detail = this.conversation(conversationId);
    const existing = this.#store.findRequest(conversationId, input.requestId);
    if (existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) throw new ApplicationError(409, "request-conflict", "请求标识已用于其他内容。");
      return RunSchema.parse(existing.run);
    }
    if (detail.runs.some(run => run.status === "running")) throw new ApplicationError(409, "conversation-busy", "当前对话仍在执行，请等待或取消后再发送。");
    const resolved = this.#models.resolve("chat");
    const provider = resolved.provider;
    const policy = resolved.policy;
    const parameters = policy.parameters;
    const now = Date.now();
    const run: RunRecord = {
      id: randomUUID(), conversationId, requestId: input.requestId, providerId: provider.id, model: policy.model, policy,
      status: "running", turns: 0, content: [], createdAt: now, updatedAt: now,
    };
    const history = this.#store.history(conversationId);
    const messages: ProviderMessage[] = [
      ...(history.length ? history : [{ role: "system" as const, content: "你是用户的私人助理。请用中文简洁回答；需要当前时间时调用 get_backend_time，所有工具操作均发生在后端机器。" }]),
      { role: "user", content: input.text },
    ];
    this.#store.startRun(run, input);
    const controller = new AbortController();
    const settled = Promise.resolve().then(async () => {
      const startMessage = (createdAt: number) => {
        if (run.messageCreatedAt !== undefined) return;
        run.messageCreatedAt = createdAt;
        this.#store.startAssistantMessage(run, createdAt);
      };
      const finishContent = () => {
        const pending = run.pendingContent;
        if (pending) run.content.splice(pending.insertAt, 0, ...pending.parts.map(part => ({ ...part, incomplete: true as const })));
        delete run.pendingContent;
        delete run.activity;
      };
      try {
        for await (const event of this.#runtime.run({ messages, model: policy.model, maxTurns: this.#limits.maxTurns, timeoutMs: this.#limits.timeoutMs, ...parameters }, {
          provider, tools: this.#tools, allowedTools: this.#tools.map(tool => tool.name), signal: controller.signal,
        })) {
          if (event.type === "message-start") {
            startMessage(event.createdAt);
            run.activity = { type: "thinking", turn: event.turn };
          }
          else if (event.type === "text-delta" || event.type === "reasoning-delta") {
            startMessage(Date.now());
            run.firstOutputAt ??= Date.now();
            const type = event.type === "text-delta" ? "text" : "reasoning";
            const pending = run.pendingContent ??= { insertAt: run.content.length, parts: [] };
            const existing = pending.parts.find(part => part.type === type && part.turn === event.turn && part.index === event.index);
            if (existing) existing.text += event.text;
            else {
              pending.parts.push({ type, turn: event.turn, index: event.index, text: event.text });
              pending.parts.sort((a, b) => a.turn - b.turn || a.index - b.index);
            }
            // Deltas are backend recovery data, not a public snapshot revision.
            this.#store.updateRun(run);
            continue;
          } else if (event.type === "assistant-message") {
            startMessage(Date.now());
            if (event.message.content.some(part => (part.type === "text" || part.type === "reasoning") && part.text.length > 0)) run.firstOutputAt ??= Date.now();
            // Publish one complete model message, including blocks with no deltas.
            const insertAt = run.pendingContent?.insertAt ?? run.content.length;
            if (run.pendingContent) {
              run.pendingContent.parts = run.pendingContent.parts.filter(part => part.turn !== event.turn);
              if (!run.pendingContent.parts.length) delete run.pendingContent;
            }
            if (event.incomplete) {
              const pending = run.pendingContent ??= { insertAt, parts: [] };
              event.message.content.forEach((part, index) => {
                if (part.type !== "tool-call") pending.parts.push({ type: part.type, turn: event.turn, index, text: part.text });
              });
              this.#store.updateRun(run);
              continue;
            }
            run.content = run.content.filter(part => part.type === "tool" || part.turn !== event.turn);
            event.message.content.forEach((part, index) => {
              if (part.type !== "tool-call") run.content.push({ type: part.type, turn: event.turn, index, text: part.text });
            });
            run.turns = event.turn;
            delete run.activity;
          }
          else if (event.type === "tool-start") {
            startMessage(Date.now());
            run.activity = { type: "tool", callId: event.toolCallId, name: event.name };
            run.content.push({ type: "tool", callId: event.toolCallId, name: event.name, arguments: JSON.stringify(event.arguments), status: "running", startedAt: Date.now() });
          }
          else if (event.type === "tool-end") {
            const tool = run.content.findLast(part => part.type === "tool" && part.callId === event.toolCallId && part.status === "running");
            if (tool?.type === "tool") { tool.status = event.isError ? "failed" : "completed"; tool.output = event.content; tool.finishedAt = Date.now(); }
            delete run.activity;
          } else if (event.type === "done") {
            run.status = event.result.status;
            run.finishedAt = Date.now();
            run.turns = event.result.turns;
            finishContent();
            if (event.result.error) run.error = event.result.error;
            for (const part of run.content) if (part.type === "tool" && part.status === "running") { part.status = "failed"; part.finishedAt = run.finishedAt; }
            run.updatedAt = Math.max(Date.now(), run.updatedAt + 1);
            this.#store.finishRun(run, run.status === "completed" ? event.result.messages : undefined);
            this.#publish(run);
            return;
          }
          run.updatedAt = Math.max(Date.now(), run.updatedAt + 1);
          this.#store.updateRun(run);
          this.#publish(run);
        }
        throw new Error("Runtime ended without a result");
      } catch (error) {
        run.status = controller.signal.aborted ? "cancelled" : "failed";
        run.finishedAt = Date.now();
        finishContent();
        run.error = { code: error instanceof ProviderError ? error.code : "execution", message: "执行未能完成，请检查模型连接或重新发送。" };
        for (const part of run.content) if (part.type === "tool" && part.status === "running") { part.status = "failed"; part.finishedAt = run.finishedAt; }
        run.updatedAt = Math.max(Date.now(), run.updatedAt + 1);
        this.#store.finishRun(run);
        this.#publish(run);
      }
    }).finally(() => { this.#active.delete(run.id); });
    this.#active.set(run.id, { controller, settled });
    return RunSchema.parse(run);
  }

  cancel(id: string): RunSnapshot {
    const run = this.run(id);
    this.#active.get(id)?.controller.abort();
    return run;
  }

  subscribe(id: string, listener: (run: RunSnapshot) => void): () => void {
    this.run(id);
    const listeners = this.#listeners.get(id) ?? new Set();
    listeners.add(listener); this.#listeners.set(id, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.#listeners.delete(id); };
  }

  waitForUpdate(id: string, after: number, signal: AbortSignal): Promise<RunSnapshot> {
    const current = this.run(id);
    if (current.status !== "running" || current.updatedAt > after || signal.aborted) return Promise.resolve(current);
    return new Promise(resolve => {
      const finish = (run: RunSnapshot) => {
        unsubscribe();
        signal.removeEventListener("abort", aborted);
        resolve(run);
      };
      const aborted = () => finish(this.run(id));
      const unsubscribe = this.subscribe(id, finish);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  #publish(run: RunRecord): void {
    for (const listener of this.#listeners.get(run.id) ?? []) {
      try { listener(RunSchema.parse(run)); }
      catch {
        this.#listeners.get(run.id)?.delete(listener);
        console.error("Run subscriber disconnected after an observer error.");
      }
    }
  }

  async stop(): Promise<void> {
    const active = [...this.#active.values()];
    for (const run of active) run.controller.abort();
    await Promise.allSettled(active.map(run => run.settled));
  }
}
