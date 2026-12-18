import { z } from "zod";
import type { AssistantMessage, CompletionRequest, InputPart, JsonObject, LlmProvider, ModelHttpRequest, ProviderMessage, TokenUsage, ToolDefinition } from "../provider/index.ts";

// References stay on the tool event. Only content is passed to Pi and the provider.
export const ToolImageSchema = z.strictObject({
  id: z.string().min(1), width: z.int().positive(), height: z.int().positive(),
  byteSize: z.int().positive(), mimeType: z.literal("image/webp"),
});

export interface RuntimeToolResult {
  content: InputPart[];
  image?: z.infer<typeof ToolImageSchema>;
}

export interface RuntimeTool extends ToolDefinition {
  execute(args: JsonObject, signal: AbortSignal, context?: { hasImage(data: string): boolean }): Promise<RuntimeToolResult>;
}

export interface RuntimeRequest {
  messages: ProviderMessage[];
  model: string;
  maxTurns?: number;
  maxOutputTokens?: number;
  thinkingEnabled?: boolean;
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  includeThoughts?: boolean;
  vertexSafetySettings?: CompletionRequest["vertexSafetySettings"];
  thinkingBudgetTokens?: number;
  verbosity?: "low" | "medium" | "high";
  timeoutMs?: number;
}

export interface RuntimeServices {
  provider: LlmProvider;
  tools: RuntimeTool[];
  /** Checked again immediately before execution, independently of advertised tools. */
  allowedTools: string[];
  signal?: AbortSignal;
  prepareContext?: (messages: ProviderMessage[], signal: AbortSignal) => Promise<ProviderMessage[]>;
  onModelRequest?: (turn: number, context: RequestContext, request: ModelHttpRequest) => RequestCompletion | undefined;
}

export type RequestCompletion = (status: RuntimeResult["status"], usage?: Partial<TokenUsage>) => void;

export interface RequestContext {
  messageRoles: ProviderMessage["role"][];
  tools: string[];
  toolResults: { name: string; toolCallId: string }[];
}

export interface RuntimeResult {
  status: "completed" | "failed" | "cancelled" | "limited";
  /** The supplied input followed by new continuation messages, including tool results and no partial tool arguments. */
  messages: ProviderMessage[];
  turns: number;
  error?: { code: string; message: string };
}

export interface ToolInvocation {
  turn: number;
  toolCallId: string;
  name: string;
}

export type RuntimeEvent =
  | { type: "message-start"; turn: number; createdAt: number }
  | { type: "text-delta" | "reasoning-delta"; text: string; index: number; turn: number }
  | { type: "assistant-message"; message: AssistantMessage; turn: number; incomplete?: true }
  | (ToolInvocation & { type: "tool-register"; signal: AbortSignal; acknowledge(registeredAt?: number): void })
  | (ToolInvocation & { type: "tool-start"; arguments: JsonObject; startedAt?: number; registeredAt?: number; skipped?: true })
  | (ToolInvocation & RuntimeToolResult & { type: "tool-end"; isError: boolean })
  | (ToolInvocation & { type: "tool-skipped"; arguments: JsonObject; registeredAt: number; finishedAt: number })
  | { type: "done"; result: RuntimeResult };

export interface AgentRuntime {
  run(request: RuntimeRequest, services: RuntimeServices): AsyncIterable<RuntimeEvent>;
}
