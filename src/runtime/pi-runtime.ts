import { runAgentLoop } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { z } from "zod";
import { ImageRequestSize, InputPartsSchema, ProviderError, ProviderMessageSchema, VertexSafetySettingsSchema } from "../provider/index.ts";
import type { JsonObject, ProviderMessage } from "../provider/index.ts";
import type { AgentRuntime, RuntimeEvent, RuntimeRequest, RuntimeResult, RuntimeServices, RuntimeToolResult, ToolInvocation } from "./contracts.ts";
import { ToolImageSchema } from "./contracts.ts";
import { abortable, Channel } from "./channel.ts";
import { fromPi, toPi } from "./messages.ts";
import { providerBridge } from "./provider-bridge.ts";

const limits = z.object({
  model: z.string().min(1), messages: z.array(ProviderMessageSchema).min(1), maxTurns: z.number().int().min(1).max(100).default(8),
  maxOutputTokens: z.number().int().positive().optional(),
  thinkingEnabled: z.boolean().optional(), reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  includeThoughts: z.boolean().optional(),
  vertexSafetySettings: VertexSafetySettingsSchema.optional(),
  thinkingBudgetTokens: z.number().int().min(1).max(2_147_483_647).optional(), verbosity: z.enum(["low", "medium", "high"]).optional(),
  timeoutMs: z.number().int().min(1).max(2_147_483_647).default(120_000),
}).refine(value => value.thinkingEnabled !== false || (value.reasoningEffort === undefined && value.thinkingBudgetTokens === undefined));
const toolNames = z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/));
const jsonObject = z.record(z.string(), z.json());

const toolResult = z.strictObject({ content: InputPartsSchema, image: ToolImageSchema.optional() })
  .refine(({ content, image }) => !image || (content.filter(part => part.type === "image").length === 1
    && content.some(part => part.type === "image" && part.mimeType === image.mimeType)));
const failedContent = (): RuntimeToolResult["content"] => [{ type: "text", text: "工具执行失败或未执行。" }];

const toolFailure = (message: string) => ({
  content: [{ type: "text" as const, text: message }], details: {}, isError: true, terminate: true,
});

function closeToolHistory(messages: ProviderMessage[]): ProviderMessage[] {
  const pending = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") for (const block of message.content) if (block.type === "tool-call") pending.set(block.id, block.name);
    if (message.role === "tool") pending.delete(message.toolCallId);
  }
  return [...messages, ...[...pending].map(([toolCallId, name]) => ({ role: "tool" as const, toolCallId, name, content: "任务已中断；工具未完成或结果未确认，请勿假设已执行。", isError: true }))];
}

export function createPiRuntime(): AgentRuntime {
  return {
    async *run(request: RuntimeRequest, services: RuntimeServices): AsyncGenerator<RuntimeEvent> {
      const parsed = limits.safeParse(request);
      if (!parsed.success || !toolNames.safeParse(services.allowedTools).success || new Set(services.tools.map(tool => tool.name)).size !== services.tools.length) {
        yield { type: "done", result: { status: "failed", messages: [], turns: 0, error: { code: "invalid-request", message: "无效的任务参数或工具配置。" } } };
        return;
      }
      const channel = new Channel<RuntimeEvent>();
      const controller = new AbortController();
      const allowed = new Set(services.allowedTools);
      const history: ProviderMessage[] = [...parsed.data.messages];
      let turns = 0;
      let pendingTool: (ToolInvocation & { arguments: JsonObject }) | undefined;
      let timedOut = false;
      let limitReached = false;
      let error: RuntimeResult["error"];
      const cancel = () => controller.abort();
      services.signal?.addEventListener("abort", cancel, { once: true });
      if (services.signal?.aborted) cancel();
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException("Runtime deadline exceeded", "TimeoutError"));
      }, parsed.data.timeoutMs);
      timer.unref();
      const model: Model<"alice-provider"> = { id: request.model, name: request.model, api: "alice-provider", provider: services.provider.id, baseUrl: "", reasoning: false, input: ["text", "image"], contextWindow: Number.MAX_SAFE_INTEGER, maxTokens: Number.MAX_SAFE_INTEGER, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
      const toolError = () => { error ??= { code: "tool-error", message: "工具执行失败。" }; };
      const visibleImages = new Set<string>();
      let size: ImageRequestSize;
      const onInput = (input: ProviderMessage[]) => {
        // A prepareContext callback may replace the input between turns.
        size = new ImageRequestSize(services.provider.id, input);
        visibleImages.clear();
        for (const message of input) {
          if ((message.role === "user" || message.role === "tool") && Array.isArray(message.content)) {
            for (const part of message.content) if (part.type === "image") visibleImages.add(part.data);
          }
        }
      };
      const toolContext = { hasImage: (data: string) => visibleImages.has(data) };
      const tools: AgentTool<JsonObject>[] = services.tools.map(tool => ({
        name: tool.name, label: tool.name, description: tool.description, parameters: tool.parameters,
        execute: async (toolCallId, args) => {
          if (!allowed.has(tool.name)) {
            error = { code: "permission-denied", message: "工具未获本次任务授权。" };
            return toolFailure(error.message);
          }
          const validated = jsonObject.safeParse(args);
          if (!validated.success) {
            toolError();
            return toolFailure("工具参数无效。");
          }
          const call = pendingTool;
          pendingTool = undefined;
          if (!call || call.toolCallId !== toolCallId || call.name !== tool.name) {
            error = { code: "tool-registration", message: "工具调用登记失败，工具未执行。" };
            return toolFailure(error.message);
          }
          const signal = controller.signal;
          if (signal.aborted) return toolFailure("工具调用已取消。");
          const { arguments: proposedArguments, ...invocation } = call;
          const confirmation = Promise.withResolvers<void>();
          let registeredAt: number | undefined;
          // The consumer reads this after the assistant message and confirms only after committing.
          channel.push({ type: "tool-register", ...invocation, signal, acknowledge(timestamp) {
            registeredAt = timestamp;
            confirmation.resolve();
          } });
          await abortable(confirmation.promise, signal).catch(cause => { if (!signal.aborted) throw cause; });
          if (signal.aborted) {
            if (registeredAt !== undefined) {
              channel.push({ type: "tool-skipped", ...invocation, arguments: proposedArguments, registeredAt, finishedAt: Date.now() });
            }
            return toolFailure("工具调用已取消。");
          }
          if (registeredAt === undefined) {
            error = { code: "tool-registration", message: "工具调用登记失败，工具未执行。" };
            return toolFailure(error.message);
          }
          channel.push({ type: "tool-start", ...invocation, arguments: proposedArguments, registeredAt, startedAt: Date.now() });
          const observed: { result?: RuntimeToolResult & { isError: boolean } } = {};
          const execution = (async () => {
            try {
              const output = toolResult.parse(await tool.execute(validated.data, signal, toolContext));
              if (!signal.aborted) observed.result = { ...output, isError: false };
            } catch {
              if (!signal.aborted) observed.result = { content: failedContent(), isError: true };
            }
          })();
          await abortable(execution, signal).catch(cause => { if (!signal.aborted) throw cause; });
          // An abort of the wait alone gives us no observed tool result.
          const { result } = observed;
          if (!result) return toolFailure("已停止等待工具返回。");
          channel.push({ type: "tool-end", ...invocation, ...result });
          if (result.isError) {
            toolError();
            return toolFailure("工具执行失败。");
          }
          // Keep the completed tool snapshot, but stop an oversized batch before
          // accumulating more images or attempting the next model request.
          try { size.addParts(result.content); }
          catch (cause) {
            if (!(cause instanceof ProviderError)) throw cause;
            error = { code: cause.code, message: cause.message };
            // The next request is too large, but this tool already succeeded.
            return { content: result.content, details: {}, terminate: true };
          }
          // Later sequential calls in the same turn can already reuse this result.
          for (const part of result.content) if (part.type === "image") visibleImages.add(part.data);
          return { content: result.content, details: {} };
        },
      }));
      const emit = (event: AgentEvent): void => {
        if (event.type === "turn_start") {
          turns++;
          channel.push({ type: "message-start", turn: turns, createdAt: Date.now() });
        }
        if (event.type === "message_update") {
          const update = event.assistantMessageEvent;
          if (update.type === "text_delta" || update.type === "thinking_delta") channel.push({ type: update.type === "text_delta" ? "text-delta" : "reasoning-delta", text: update.delta, index: update.contentIndex, turn: turns });
        }
        if (event.type === "message_end") {
          const message = event.message;
          if (message.role === "assistant") {
            const converted = fromPi(message);
            if (converted.role === "assistant") {
              const complete = message.stopReason === "stop" || message.stopReason === "toolUse";
              if (complete) history.push(converted);
              channel.push({ type: "assistant-message", message: converted, turn: turns, ...(!complete ? { incomplete: true as const } : {}) });
            }
          } else if (message.role === "toolResult") {
            const converted = fromPi(message);
            if (converted.role === "tool" && message.isError) converted.content = "工具执行失败或未执行。";
            history.push(converted);
          }
        }
        if (event.type === "tool_execution_start") {
          pendingTool = { turn: turns, toolCallId: event.toolCallId, name: event.toolName, arguments: jsonObject.parse(event.args) };
        }
        if (event.type === "tool_execution_end" && pendingTool) {
          const { arguments: args, ...invocation } = pendingTool;
          pendingTool = undefined;
          if (controller.signal.aborted) return;
          toolError();
          channel.push({ type: "tool-start", ...invocation, arguments: args, skipped: true });
          channel.push({ type: "tool-end", ...invocation, content: failedContent(), isError: true });
        }
      };
      const producer = (async () => {
        try {
          if (controller.signal.aborted) return;
          await runAgentLoop([], { messages: toPi(parsed.data.messages, model), tools }, {
            model, convertToLlm: messages => messages, toolExecution: "sequential",
            beforeToolCall: async ({ toolCall }) => {
              if (error) return { block: true, reason: "本次任务已失败，后续工具未执行。", terminate: true };
              if (!allowed.has(toolCall.name)) {
                error = { code: "permission-denied", message: "工具未获本次任务授权。" };
                return { block: true, reason: error.message, terminate: true };
              }
              return undefined;
            },
            finishTurn: ({ message, toolResults }) => {
              if (message.stopReason === "length") { limitReached = true; return { action: "end" }; }
              if (toolResults.some(result => result.isError) || error || controller.signal.aborted) return { action: "end" };
              if (turns >= parsed.data.maxTurns && message.content.some(part => part.type === "toolCall")) { limitReached = true; return { action: "end" }; }
              return undefined;
            },
          }, emit, controller.signal, providerBridge(request, services, controller.signal, onInput, () => turns, (code, message) => { error = { code, message }; }));
        } catch {
          error ??= { code: "runtime-error", message: "任务执行失败。" };
        } finally {
          clearTimeout(timer);
          services.signal?.removeEventListener("abort", cancel);
          const status: RuntimeResult["status"] = timedOut ? "limited" : controller.signal.aborted ? "cancelled" : error ? "failed" : limitReached ? "limited" : "completed";
          if (timedOut) error = { code: "timeout", message: "任务已达到时间上限。" };
          else if (controller.signal.aborted) error = { code: "cancelled", message: "任务已取消。" };
          else if (limitReached) error = { code: "limit", message: "任务已达到轮数或输出上限。" };
          channel.push({ type: "done", result: { status, messages: closeToolHistory(history), turns, ...(error ? { error } : {}) } });
          channel.end();
        }
      })();
      try { for await (const event of channel) yield event; }
      finally { controller.abort(); await producer; }
    },
  };
}
