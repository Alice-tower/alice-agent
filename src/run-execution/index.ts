import { z } from "zod";
import { ApplicationError } from "../api/application-error.ts";
import { ImageInfoSchema, isRunActive, type ContextAssembly, type ExecutionSnapshot, type ModelRequestDetail } from "../api/contracts.ts";
import { ImageRequestSize, ProviderError, type ProviderMessage, type ResolvedModel, type TokenUsage } from "../provider/index.ts";
import type { AgentRuntime, RequestCompletion, RuntimeEvent, RuntimeResult, RuntimeServices, ToolInvocation } from "../runtime/index.ts";
import { historyTimeout, loadHistoryWithinBudget, type LoadHistory } from "./input.ts";

export { prepareImages, sameImages, type ChatInput } from "./input.ts";

export const PendingRunContentSchema = z.object({
  insertAt: z.number().int().nonnegative(),
  parts: z.array(z.object({
    type: z.enum(["text", "reasoning"]), turn: z.number().int().positive(),
    index: z.number().int().nonnegative(), text: z.string(),
  })),
});

// Pending content is durable for interruption recovery and omitted from public snapshots.
export type ExecutionRecord<Snapshot extends ExecutionSnapshot = ExecutionSnapshot> =
  Snapshot & { pendingContent?: z.infer<typeof PendingRunContentSchema> };

export interface ExecutionOptions {
  runtime: AgentRuntime;
  limits?: { maxTurns: number; timeoutMs: number };
}

type ToolContent = Extract<ExecutionSnapshot["content"][number], { type: "tool" }>;
export type ToolInvocationUpdate =
  | { type: "started"; turn: number; tool: ToolContent; skipped?: true }
  | { type: "finished"; turn: number; callId: string; name: string; status: "completed" | "failed"; output: string; image?: ToolContent["image"]; finishedAt: number }
  | { type: "skipped"; turn: number; callId: string; name: string; finishedAt: number };

export type AssistantEvent = Extract<RuntimeEvent, { type: "assistant-message" }>;
export type ModelRequestRecord = Pick<ModelRequestDetail, "turn" | "createdAt" | "model" | "assembly" | "request">;
export type FinishModelRequest = (result: {
  status: RuntimeResult["status"] | "interrupted";
  finishedAt: number;
  usage?: Partial<TokenUsage>;
}) => void;

export interface RunPersistence<Snapshot extends ExecutionSnapshot = ExecutionSnapshot> {
  run(id: string): ExecutionRecord<Snapshot> | undefined;
  markCancelling(run: ExecutionRecord<Snapshot>): void;
  registerTool(run: ExecutionRecord<Snapshot>, call: ToolInvocation, registeredAt: number): void;
  updateRun(run: ExecutionRecord<Snapshot>, toolUpdate?: ToolInvocationUpdate, event?: AssistantEvent): void;
  finishRun(run: ExecutionRecord<Snapshot>): ExecutionRecord<Snapshot>;
  saveModelRequest(run: ExecutionRecord<Snapshot>, record: ModelRequestRecord): FinishModelRequest;
}

function finishContent(run: ExecutionRecord): void {
  const pending = run.pendingContent;
  if (pending) run.content.splice(pending.insertAt, 0, ...pending.parts.map(part => ({ ...part, incomplete: true as const })));
  delete run.pendingContent;
  delete run.activity;
  for (const part of run.content) {
    if (part.type === "tool" && part.status === "running") part.status = "unknown";
  }
}

const backendShutdown = Symbol("backend-shutdown");
type RunOutcome = Exclude<ExecutionSnapshot["status"], "running" | "cancelling">;

function finishSnapshot(run: ExecutionRecord, status: RunOutcome, error?: ExecutionSnapshot["error"]): void {
  const finishedAt = Date.now();
  run.status = status;
  run.finishedAt = finishedAt;
  run.updatedAt = Math.max(finishedAt, run.updatedAt + 1);
  if (error) run.error = error;
  finishContent(run);
}

export function markRunInterrupted(run: ExecutionRecord): void {
  finishSnapshot(run, "interrupted", { code: "interrupted", message: "后端停止时任务仍在执行。已保留执行记录，未自动重放工具。" });
}

/** Tracks one service's runtime events, cancellation and public snapshots. */
export class RunExecution<Snapshot extends ExecutionSnapshot> {
  readonly #active = new Map<string, { record: ExecutionRecord<Snapshot>; controller: AbortController; settled: Promise<void> }>();
  readonly #listeners = new Map<string, Set<(run: Snapshot) => void>>();
  readonly #store: RunPersistence<Snapshot>;
  readonly #schema: z.ZodType<Snapshot>;
  readonly #runtime: AgentRuntime;
  readonly #limits: NonNullable<ExecutionOptions["limits"]>;

  constructor(options: ExecutionOptions, store: RunPersistence<Snapshot>, schema: z.ZodType<Snapshot>) {
    this.#store = store;
    this.#schema = schema;
    this.#runtime = options.runtime;
    this.#limits = options.limits ?? { maxTurns: 8, timeoutMs: 180_000 };
  }

  start(
    run: ExecutionRecord<Snapshot>,
    { messages, tools, allowedTools, prepareContext, assembly, loadHistory }: {
      messages: ProviderMessage[]; assembly: ContextAssembly;
      loadHistory?: LoadHistory;
    } & Pick<RuntimeServices, "tools" | "allowedTools" | "prepareContext">,
    { provider, policy }: ResolvedModel,
  ): Snapshot {
    const controller = new AbortController();
    const deadline = performance.now() + this.#limits.timeoutMs;
    const settled = Promise.resolve().then(async () => {
      try {
        let { timeoutMs } = this.#limits;
        if (loadHistory) {
          const size = new ImageRequestSize(provider.id, messages);
          ({ messages, assembly, timeoutMs } = await loadHistoryWithinBudget(loadHistory, size, controller, deadline));
        }
        for await (const event of this.#runtime.run({ messages, model: policy.model, maxTurns: this.#limits.maxTurns, timeoutMs, ...policy.parameters }, {
          provider, tools, allowedTools, prepareContext, signal: controller.signal,
          onModelRequest: (turn, round, request) => this.#recordRequest(run, controller.signal, {
            turn, createdAt: Date.now(), model: policy.model, assembly: { initial: assembly, policy, round }, request,
          }),
        })) {
          let toolUpdate: ToolInvocationUpdate | undefined;
          if (event.type === "message-start") {
            run.messageCreatedAt ??= event.createdAt;
            run.activity = { type: "thinking", turn: event.turn };
          } else if (event.type === "text-delta" || event.type === "reasoning-delta") {
            run.messageCreatedAt ??= Date.now();
            if (event.text.length > 0) run.firstOutputAt ??= Date.now();
            const type = event.type === "text-delta" ? "text" : "reasoning";
            const pending = run.pendingContent ??= { insertAt: run.content.length, parts: [] };
            const existing = pending.parts.find(part => part.type === type && part.turn === event.turn && part.index === event.index);
            if (existing) existing.text += event.text;
            else {
              pending.parts.push({ type, turn: event.turn, index: event.index, text: event.text });
              pending.parts.sort((a, b) => a.turn - b.turn || a.index - b.index);
            }
            this.#store.updateRun(run);
            continue;
          } else if (event.type === "assistant-message") {
            run.messageCreatedAt ??= Date.now();
            if (event.message.content.some(part => (part.type === "text" || part.type === "reasoning") && part.text.length > 0)) run.firstOutputAt ??= Date.now();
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
              this.#store.updateRun(run, undefined, event);
              continue;
            }
            run.content = run.content.filter(part => part.type === "tool" || part.turn !== event.turn);
            event.message.content.forEach((part, index) => {
              if (part.type !== "tool-call") run.content.push({ type: part.type, turn: event.turn, index, text: part.text });
            });
            run.turns = event.turn;
            delete run.activity;
          } else if (event.type === "tool-register") {
            let registeredAt: number | undefined;
            try {
              if (!event.signal.aborted && !controller.signal.aborted) {
                const timestamp = Date.now();
                this.#store.registerTool(run, event, timestamp);
                registeredAt = timestamp;
              }
            } catch {
              event.acknowledge();
              continue;
            }
            event.acknowledge(registeredAt);
            continue;
          } else if (event.type === "tool-start") {
            const startedAt = event.skipped ? undefined : event.startedAt ?? Date.now();
            run.messageCreatedAt ??= startedAt ?? Date.now();
            run.activity = { type: "tool", callId: event.toolCallId, name: event.name };
            const tool: ToolContent = {
              type: "tool", callId: event.toolCallId, name: event.name,
              arguments: JSON.stringify(event.arguments), status: "running",
              ...(startedAt !== undefined && { startedAt }),
              ...(event.registeredAt !== undefined && { registeredAt: event.registeredAt }),
            };
            run.content.push(tool);
            toolUpdate = { type: "started", turn: event.turn, tool, skipped: event.skipped };
          } else if (event.type === "tool-end") {
            const tool = run.content.findLast(part =>
              part.type === "tool" && part.callId === event.toolCallId && part.name === event.name && part.status === "running");
            if (tool?.type === "tool") {
              const status = event.isError ? "failed" : "completed";
              const finishedAt = Date.now();
              // Keep a reference on the original result, never the inline bytes.
              const image = event.image && ImageInfoSchema.parse(event.image);
              const output = event.content.flatMap(part => part.type === "text" ? [part.text] : image ? [] : [`[图片 ${part.mimeType}]`]).join("\n");
              if (image) tool.image = image;
              toolUpdate = { type: "finished", turn: event.turn, callId: tool.callId, name: tool.name, status, output, ...(image && { image }), finishedAt };
              tool.status = status;
              tool.output = output;
              tool.finishedAt = finishedAt;
            }
            delete run.activity;
          } else if (event.type === "tool-skipped") {
            const { turn, toolCallId: callId, name, registeredAt, finishedAt } = event;
            run.content.push({ type: "tool", callId, name, arguments: JSON.stringify(event.arguments), status: "skipped", registeredAt, finishedAt });
            toolUpdate = { type: "skipped", turn, callId, name, finishedAt };
            delete run.activity;
          } else if (event.type === "done") {
            run.turns = event.result.turns;
            this.#finish(run, event.result.status, event.result.error, controller.signal);
            return;
          }
          run.updatedAt = Math.max(Date.now(), run.updatedAt + 1);
          this.#store.updateRun(run, toolUpdate, event.type === "assistant-message" ? event : undefined);
          this.#publish(run);
        }
        throw new Error("Runtime ended without a result");
      } catch (error) {
        const saved = this.#store.run(run.id) ?? run;
        if (controller.signal.reason === historyTimeout) {
          return this.#finish(saved, "limited", { code: "timeout", message: "任务已达到时间上限。" }, controller.signal);
        }
        if (controller.signal.aborted) {
          return this.#finish(saved, "cancelled", { code: "cancelled", message: "任务已取消。" }, controller.signal);
        }
        this.#finish(saved, "failed", {
          code: error instanceof ProviderError ? error.code : "execution",
          message: error instanceof ProviderError && error.code === "image-request-too-large"
            ? error.message : "执行未能完成，请检查模型连接或重新发送。",
        }, controller.signal);
      }
    }).finally(() => { this.#active.delete(run.id); });
    this.#active.set(run.id, { record: run, controller, settled });
    return this.#schema.parse(run);
  }

  run(id: string): Snapshot {
    const run = this.#store.run(id);
    if (!run) throw new ApplicationError(404, "not-found", "执行任务不存在。");
    return this.#schema.parse(run);
  }

  cancel(id: string): Snapshot {
    const run = this.run(id);
    const active = this.#active.get(id);
    if (run.status !== "running" || !active) return run;
    const cancelling: ExecutionRecord<Snapshot> = {
      ...active.record, status: "cancelling", updatedAt: Math.max(Date.now(), run.updatedAt + 1),
    };
    this.#store.markCancelling(cancelling);
    active.record.status = cancelling.status;
    active.record.updatedAt = cancelling.updatedAt;
    active.controller.abort();
    this.#publish(cancelling);
    return this.#schema.parse(cancelling);
  }

  subscribe(id: string, listener: (run: Snapshot) => void): () => void {
    this.run(id);
    const listeners = this.#listeners.get(id) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#listeners.delete(id);
    };
  }

  waitForUpdate(id: string, after: number, signal: AbortSignal): Promise<Snapshot> {
    const current = this.run(id);
    if (!isRunActive(current.status) || current.updatedAt > after || signal.aborted) return Promise.resolve(current);
    return new Promise(resolve => {
      const finish = (run: Snapshot) => {
        unsubscribe();
        signal.removeEventListener("abort", aborted);
        resolve(run);
      };
      const aborted = () => finish(this.run(id));
      const unsubscribe = this.subscribe(id, finish);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  #recordRequest(run: ExecutionRecord<Snapshot>, signal: AbortSignal, record: ModelRequestRecord): RequestCompletion | undefined {
    let finish: FinishModelRequest;
    try {
      finish = this.#store.saveModelRequest(run, record);
    } catch {
      console.error("Could not save the model request record.");
      return undefined;
    }
    return (status, usage) => {
      try {
        const interrupted = status === "cancelled" && signal.reason === backendShutdown;
        finish({ status: interrupted ? "interrupted" : status, finishedAt: Date.now(), usage });
      } catch {
        console.error("Could not finalize the model request record.");
      }
    };
  }

  #finish(run: ExecutionRecord<Snapshot>, status: RunOutcome, error: ExecutionSnapshot["error"], signal: AbortSignal): void {
    if (status === "cancelled" && signal.reason === backendShutdown) markRunInterrupted(run);
    else finishSnapshot(run, status, error);
    this.#publish(this.#store.finishRun(run));
  }

  #publish(run: ExecutionRecord<Snapshot>): void {
    const listeners = this.#listeners.get(run.id);
    if (!listeners) return;
    for (const listener of listeners) {
      try { listener(this.#schema.parse(run)); }
      catch {
        listeners.delete(listener);
        console.error("Run subscriber disconnected after an observer error.");
      }
    }
    if (!listeners.size) this.#listeners.delete(run.id);
  }

  async stop(): Promise<void> {
    const active = [...this.#active.values()];
    for (const run of active) run.controller.abort(backendShutdown);
    await Promise.allSettled(active.map(run => run.settled));
  }
}
