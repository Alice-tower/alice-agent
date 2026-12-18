import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import type { AssistantMessage as PiAssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { ProviderError, type ProviderMessage, type TokenUsage } from "../provider/index.ts";
import type { RequestCompletion, RequestContext, RuntimeRequest, RuntimeResult, RuntimeServices } from "./contracts.ts";
import { abortable } from "./channel.ts";
import { declaredTools, emptyUsage, fromPi, piAssistant } from "./messages.ts";

export function providerBridge(request: RuntimeRequest, services: RuntimeServices, signal: AbortSignal, onInput: (messages: ProviderMessage[]) => void, currentTurn: () => number, failed: (code: string, message: string) => void): StreamFn {
  return (model, context) => {
    const turn = currentTurn();
    const stream = createAssistantMessageEventStream();
    const partial: PiAssistantMessage = { role: "assistant", api: "alice-provider", provider: services.provider.id, model: request.model, content: [], usage: emptyUsage(), stopReason: "pending", timestamp: Date.now() };
    void (async () => {
      let iterator: AsyncIterator<import("../provider/index.ts").ProviderEvent> | undefined;
      let closed = false;
      let status: RuntimeResult["status"] = "failed";
      let pending: RequestCompletion | undefined;
      let reportedUsage: Partial<TokenUsage> | undefined;
      async function finishRequest(outcome: RuntimeResult["status"]): Promise<void> {
        const complete = pending;
        const usage = reportedUsage;
        pending = undefined;
        reportedUsage = undefined;
        if (!complete) return;
        try { await complete(outcome, usage); }
        catch { console.error("Could not finalize the model request record."); }
      }
      try {
        const messages = context.messages.map(fromPi).filter(message => message.role !== "system" || message.content !== "");
        const input = services.prepareContext ? await abortable(services.prepareContext(messages, signal), signal) : messages;
        onInput(input);
        const tools = declaredTools(getCurrentTools(context.messages));
        const observer = services.onModelRequest;
        const requestContext: RequestContext | undefined = observer && {
          messageRoles: input.map(message => message.role), tools: tools.map(tool => tool.name),
          toolResults: input.filter(message => message.role === "tool").map(({ name, toolCallId }) => ({ name, toolCallId })),
        };
        iterator = services.provider.stream({
          model: request.model, messages: input,
          tools,
          maxOutputTokens: request.maxOutputTokens,
          thinkingEnabled: request.thinkingEnabled, reasoningEffort: request.reasoningEffort,
          includeThoughts: request.includeThoughts,
          ...(request.vertexSafetySettings !== undefined && { vertexSafetySettings: request.vertexSafetySettings }),
          thinkingBudgetTokens: request.thinkingBudgetTokens, verbosity: request.verbosity,
        }, {
          signal, timeoutMs: request.timeoutMs ?? 120_000,
          ...(observer && requestContext && {
            onHttpRequest: httpRequest => {
              if (closed || signal.aborted) return;
              // A retry is another send, even if the model turn hasn't changed.
              if (pending) void finishRequest("failed");
              pending = observer(turn, requestContext, httpRequest);
            },
            onUsage: counts => {
              if (pending && !closed && !signal.aborted) reportedUsage = { ...reportedUsage, ...counts };
            },
          }),
        })[Symbol.asyncIterator]();
        let started = false;
        while (true) {
          const next = await abortable(iterator.next(), signal);
          if (next.done) break;
          const event = next.value;
          if (!started) { started = true; stream.push({ type: "start", partial }); }
          if (event.type === "text-delta" || event.type === "reasoning-delta") {
            const existing = partial.content[event.index];
            if (event.type === "text-delta") {
              if (!existing) partial.content[event.index] = { type: "text", text: "" };
              const block = partial.content[event.index];
              if (block?.type !== "text") throw new Error("Invalid content block");
              block.text += event.text;
              stream.push({ type: "text_delta", contentIndex: event.index, delta: event.text, partial });
            } else {
              if (!existing) partial.content[event.index] = { type: "thinking", thinking: "" };
              const block = partial.content[event.index];
              if (block?.type !== "thinking") throw new Error("Invalid content block");
              block.thinking += event.text;
              stream.push({ type: "thinking_delta", contentIndex: event.index, delta: event.text, partial });
            }
          } else if (event.type === "done") {
            reportedUsage ??= event.result.usage;
            const message = piAssistant(event.result.message, model, event.result.finishReason, event.result.usage);
            status = event.result.finishReason === "length" ? "limited" : "completed";
            stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : event.result.finishReason === "length" ? "length" : "stop", message });
            return;
          }
        }
        throw new Error("Provider ended without result");
      } catch (error) {
        const code = signal.aborted ? "cancelled" : error instanceof ProviderError ? error.code : "provider-error";
        const timedOut = code === "timeout" || (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError");
        status = timedOut ? "limited" : code === "cancelled" ? "cancelled" : "failed";
        const message = error instanceof ProviderError ? error.message : signal.aborted ? "任务已取消。" : "模型调用失败。";
        failed(code, message);
        partial.stopReason = signal.aborted ? "aborted" : "error";
        partial.errorMessage = message;
        stream.push({ type: "error", reason: partial.stopReason, error: partial });
      } finally {
        closed = true;
        void finishRequest(status);
        stream.end();
        if (iterator?.return) void Promise.resolve(iterator.return()).catch(() => {});
      }
    })();
    return stream;
  };
}
