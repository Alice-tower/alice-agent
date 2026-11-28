import type { Conversation, ConversationDetail, PersistentChatDetail, RunSnapshot, SubmitMessage } from "../api/contracts.ts";
import type { UserMessagePrefix } from "../context/index.ts";
import type { ProviderMessage } from "../provider/index.ts";
import type { ExecutionRecord, RunPersistence } from "../run-execution/index.ts";

export type RunRecord = ExecutionRecord<RunSnapshot>;
type ChatRunStatus = "idle" | "running" | "cancelling";

export interface ChatStore extends RunPersistence<RunSnapshot> {
  createConversation(): Conversation;
  listConversations(): Conversation[];
  conversation(id: string): ConversationDetail | undefined;
  history(id: string): ProviderMessage[];
  runStatus(conversationId: string): ChatRunStatus | undefined;
  findRequest(conversationId: string, requestId: string): { run: RunRecord; input: SubmitMessage } | undefined;
  startRun(run: Omit<RunRecord, "id">, input: SubmitMessage, prefix?: UserMessagePrefix): RunRecord;
  interruptRunning(): void;
}

export interface PersistentChatStore extends RunPersistence {
  entries(): PersistentChatDetail["entries"];
  history(): ProviderMessage[];
  runStatus(): ChatRunStatus | undefined;
  activeRun(): ExecutionRecord | undefined;
  findRequest(requestId: string): { run: ExecutionRecord; text: string } | undefined;
  startRun(run: Omit<ExecutionRecord, "id">, text: string, prefix?: UserMessagePrefix): ExecutionRecord;
  interruptRunning(): void;
}
