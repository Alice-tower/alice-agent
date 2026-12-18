import type { GoogleApiThinkingLevel, Model } from "@earendil-works/pi-ai";
import { createGoogleVertexServiceAccountClient, stream as piStream } from "@earendil-works/pi-ai/api/google-vertex";
import { GOOGLE_VERTEX_MODELS } from "@earendil-works/pi-ai/providers/google-vertex.models";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { z } from "zod";
import { VertexLocationSchema, vertexModelParametersSchema, VertexProjectIdSchema, type VertexThinkingEffort } from "../api/contracts.ts";
import type { CompletionRequest, CompletionResult, LlmProvider, ModelInfo, ProviderAdapter, ProviderConfig, ProviderEvent, RequestOptions, TokenUsage } from "./contracts.ts";
import { httpError, ProviderError } from "./errors.ts";
import { fromPiResult, fromPiToolCall, toPiMessages } from "./pi-messages.ts";
import { operation, parseConfig, parseRequest } from "./validation.ts";
import { captureModelRequest } from "./request-capture.ts";
import { ImageRequestSize } from "./image-request-size.ts";

const settingsSchema = z.strictObject({ location: VertexLocationSchema });
const catalog = new Map<string, Model<"google-vertex">>(Object.values(GOOGLE_VERTEX_MODELS).map(model => [model.id, model]));
function geminiMajorVersion(id: string): number | undefined {
  const major = /gemini-?(\d+)/.exec(id)?.[1];
  return major === undefined ? undefined : Number(major);
}
const modelId = z.string().includes("gemini")
  .refine(id => !/-(?:audio|embedding|image|live|nano-banana|omni|robotics|tts)(?:-|$)/.test(id))
  .refine(id => (geminiMajorVersion(id) ?? 4) >= 4);
const thinkingLevels: Record<VertexThinkingEffort, GoogleApiThinkingLevel> = {
  low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH",
};
const namePrefix = "publishers/google/models/";
const count = z.number().int().nonnegative().optional();
const vertexPayloadSchema = z.looseObject({ config: z.looseObject({ httpOptions: z.looseObject({}).optional() }) });
const chunkSchema = z.object({
  candidates: z.array(z.unknown()).max(1).optional(),
  usageMetadata: z.object({
    promptTokenCount: count,
    candidatesTokenCount: count,
    thoughtsTokenCount: count,
    totalTokenCount: count,
    cachedContentTokenCount: count,
  }).optional(),
});

// The SDK's request signal covers inference and catalog access, but token acquisition
// happens before those requests. Keep the same caller deadline while waiting for it.
async function waitFor<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([result, promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

function vertexError(id: string, error: unknown, fallback: "network" | "protocol"): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Error && "status" in error && typeof error.status === "number") return httpError(id, error.status);
  return new ProviderError(fallback, id, "Google Vertex request failed.");
}

class GoogleVertexProvider implements LlmProvider {
  readonly id: string;
  readonly protocol = "google-vertex";
  readonly #client: ReturnType<typeof createGoogleVertexServiceAccountClient>;
  readonly #projectId: string;
  readonly #timeoutMs: number;

  constructor(input: ProviderConfig) {
    const config = parseConfig(input);
    const settings = settingsSchema.safeParse(config.settings);
    if (config.protocol !== this.protocol || !config.serviceAccount || config.apiKey || !settings.success
      || !VertexProjectIdSchema.safeParse(config.serviceAccount.projectId).success) {
      throw new ProviderError("configuration", config.id, "Google Vertex requires a service account and location.");
    }
    this.id = config.id;
    this.#timeoutMs = config.timeoutMs ?? 120_000;
    this.#projectId = config.serviceAccount.projectId;
    this.#client = createGoogleVertexServiceAccountClient(config.serviceAccount, settings.data.location);
  }

  async listModels(options?: RequestOptions): Promise<ModelInfo[]> {
    const life = operation(this.id, this.#timeoutMs, options);
    try {
      life.check();
      const results = new Map<string, ModelInfo>();
      const pager = await waitFor(this.#client.models.list({ config: {
        queryBase: true,
        abortSignal: life.signal,
        httpOptions: { apiVersion: "v1beta1", headers: { "x-goog-user-project": this.#projectId } },
      } }), life.signal);
      while (true) {
        life.check();
        for (const model of pager.page) {
          if (typeof model.name !== "string" || !model.name.startsWith(namePrefix)) continue;
          const parsed = modelId.safeParse(model.name.slice(namePrefix.length).replace(/@default$/, ""));
          if (parsed.success) {
            const id = parsed.data;
            const name = catalog.get(id)?.name ?? (typeof model.displayName === "string" && model.displayName.trim() || id);
            results.set(id, { id, name });
          }
        }
        if (!pager.hasNextPage()) return [...results.values()];
        await waitFor(pager.nextPage(), life.signal);
      }
    } catch (error) {
      life.check();
      throw vertexError(this.id, error, "network");
    } finally {
      life.dispose();
    }
  }

  async complete(request: CompletionRequest, options?: RequestOptions): Promise<CompletionResult> {
    for await (const event of this.stream(request, options)) {
      if (event.type === "done") return event.result;
    }
    throw new ProviderError("protocol", this.id, "Google Vertex stream ended without a result.");
  }

  async *stream(input: CompletionRequest, options?: RequestOptions): AsyncIterable<ProviderEvent> {
    const request = parseRequest(input, this.id);
    const size = new ImageRequestSize(this.id, request.messages);
    const parameters = vertexModelParametersSchema(request.model).safeParse({
      maxOutputTokens: request.maxOutputTokens,
      thinkingEnabled: request.thinkingEnabled, reasoningEffort: request.reasoningEffort,
      includeThoughts: request.includeThoughts,
      vertexSafetySettings: request.vertexSafetySettings,
      thinkingBudgetTokens: request.thinkingBudgetTokens, verbosity: request.verbosity,
    });
    if (!parameters.success || !modelId.safeParse(request.model).success) {
      throw new ProviderError("invalid-request", this.id, "Unsupported Gemini model ID or generation parameters.");
    }
    const { reasoningEffort: effort, includeThoughts, vertexSafetySettings } = parameters.data;

    const life = operation(this.id, this.#timeoutMs, options);
    const toolNames = new Set(request.tools?.map(tool => tool.name));
    const toolIds = new Set<string>();
    let reportedUsage: Partial<TokenUsage> | undefined;
    let candidateTokens = 0;
    let thoughtTokens = 0;
    let failure: ProviderError | undefined;
    let receivedResponse = false;
    try {
      life.check();
      const knownModel = catalog.get(request.model);
      const major = geminiMajorVersion(request.model);
      const supportsThinking = knownModel?.reasoning ?? (major !== undefined && major >= 4);
      const model: Model<"google-vertex"> = {
        id: request.model, name: request.model, api: "google-vertex", baseUrl: "",
        input: ["text", "image"],
        contextWindow: Number.MAX_SAFE_INTEGER, maxTokens: Number.MAX_SAFE_INTEGER,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...knownModel, provider: this.id,
        reasoning: effort !== undefined || includeThoughts !== undefined || supportsThinking,
      };
      const context = normalizeContext({
        messages: toPiMessages(request.messages, model, this.#projectId),
        tools: request.tools,
      });
      const observer = options?.onHttpRequest;
      const stream = piStream(model, context, {
        client: this.#client,
        signal: life.signal,
        maxRetries: 0,
        includeThoughts,
        safetySettings: vertexSafetySettings,
        ...(effort !== undefined && { thinking: { enabled: true, level: thinkingLevels[effort] } }),
        maxTokens: request.maxOutputTokens,
        toolChoice: request.toolChoice === "required" ? "any" : request.toolChoice,
        ...((observer || size.hasImages) && { onPayload: (payload: unknown) => {
          const params = vertexPayloadSchema.parse(payload);
          const capture: typeof fetch = (url, init) => {
            try { size.checkBody(init?.body); }
            catch (error) {
              if (error instanceof ProviderError) failure = error;
              throw error;
            }
            captureModelRequest(observer, url, init);
            return fetch(url, init);
          };
          return { ...params, config: { ...params.config, httpOptions: { ...params.config.httpOptions, fetch: capture } } };
        } }),
        onHttpError: status => { failure = httpError(this.id, status); },
        onProviderStreamEvent: raw => {
          const parsed = chunkSchema.safeParse(raw);
          if (!parsed.success) throw new ProviderError("protocol", this.id, "Google Vertex returned an invalid completion chunk.");
          const reported = parsed.data.usageMetadata;
          if (!reported) return;
          const counts: Partial<TokenUsage> = {
            ...(reported.promptTokenCount !== undefined && { inputTokens: reported.promptTokenCount }),
            ...(reported.totalTokenCount !== undefined && { totalTokens: reported.totalTokenCount }),
            ...(reported.cachedContentTokenCount !== undefined && { cachedInputTokens: reported.cachedContentTokenCount }),
            ...(reported.thoughtsTokenCount !== undefined && { reasoningTokens: reported.thoughtsTokenCount }),
          };
          // Vertex can report these cumulative counters in separate chunks.
          if (reported.candidatesTokenCount !== undefined || reported.thoughtsTokenCount !== undefined) {
            candidateTokens = reported.candidatesTokenCount ?? candidateTokens;
            thoughtTokens = reported.thoughtsTokenCount ?? thoughtTokens;
            counts.outputTokens = candidateTokens + thoughtTokens;
          }
          reportedUsage = { ...reportedUsage, ...counts };
          options?.onUsage?.(counts);
        },
      });
      const events = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await waitFor(events.next(), life.signal);
        life.check();
        if (next.done) break;
        const event = next.value;
        switch (event.type) {
          case "start": receivedResponse = true; yield { type: "start" }; break;
          case "text_delta": yield { type: "text-delta", index: event.contentIndex, text: event.delta }; break;
          case "thinking_delta": yield { type: "reasoning-delta", index: event.contentIndex, text: event.delta }; break;
          case "toolcall_delta": yield { type: "tool-call-delta", index: event.contentIndex, argumentsDelta: event.delta }; break;
          case "toolcall_end": {
            const toolCall = fromPiToolCall(event.toolCall, this.id);
            if (!toolNames.has(toolCall.name) || toolIds.has(toolCall.id)
              || request.toolChoice === "none"
              || (typeof request.toolChoice === "object" && toolCall.name !== request.toolChoice.name)) {
              throw new ProviderError("protocol", this.id, "Google Vertex returned duplicate or undeclared tool calls.");
            }
            toolIds.add(toolCall.id);
            yield { type: "tool-call", index: event.contentIndex, toolCall };
            break;
          }
          case "done": {
            const inputTokens = reportedUsage?.inputTokens ?? 0;
            const outputTokens = reportedUsage?.outputTokens ?? 0;
            const usage = reportedUsage && {
              ...reportedUsage, inputTokens, outputTokens, totalTokens: reportedUsage.totalTokens ?? inputTokens + outputTokens,
            };
            yield { type: "done", result: fromPiResult(event.message, request, this.id, usage, this.#projectId) };
            return;
          }
          case "error":
            throw failure ?? new ProviderError(receivedResponse ? "protocol" : "network", this.id, "Google Vertex completion failed.");
        }
      }
      throw new ProviderError("protocol", this.id, "Google Vertex stream ended without a result.");
    } catch (error) {
      life.check();
      throw failure ?? vertexError(this.id, error, receivedResponse ? "protocol" : "network");
    } finally {
      life.dispose();
    }
  }
}

export const googleVertexAdapter: ProviderAdapter = {
  protocol: "google-vertex",
  create: config => new GoogleVertexProvider(config),
};
