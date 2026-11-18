import { z } from "zod";
import { RunSchema, type ChatMessage, type Conversation, type ConversationDetail, type RunSnapshot, type SubmitMessage } from "../api/contracts.ts";
import type { ProviderMessage } from "../provider/index.ts";

// Persist unfinished model output for interruption recovery; never expose it while running.
export const RunRecordSchema = RunSchema.extend({
  pendingContent: z.object({
    insertAt: z.number().int().nonnegative(),
    parts: z.array(z.object({
      type: z.enum(["text", "reasoning"]), turn: z.number().int().positive(),
      index: z.number().int().nonnegative(), text: z.string(),
    })),
  }).optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export interface ChatStore {
  createConversation(): Conversation;
  listConversations(): Conversation[];
  conversation(id: string): ConversationDetail | undefined;
  history(id: string): ProviderMessage[];
  run(id: string): RunRecord | undefined;
  findRequest(conversationId: string, requestId: string): { run: RunRecord; input: SubmitMessage } | undefined;
  startRun(run: RunRecord, input: SubmitMessage): void;
  startAssistantMessage(run: RunSnapshot, createdAt: number): void;
  updateRun(run: RunRecord): void;
  finishRun(run: RunRecord, history?: ProviderMessage[]): void;
  interruptRunning(): void;
  close(): void;
}

export type { ChatMessage };
