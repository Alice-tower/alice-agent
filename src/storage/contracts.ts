import type { CompressionSettings, ImageInfo, Conversation, ConversationDetail, ModelRequestDetail, ModelRequestGroup, PersistentChatDetail, RunSnapshot, SubmitMessage, TokenCounts, UserMessagePrefix } from "../api/contracts.ts";
import type { ContextHistory } from "../context/index.ts";
import type { ProviderMessage } from "../provider/index.ts";
import type { ExecutionRecord, RunPersistence } from "../run-execution/index.ts";

export type RunRecord = ExecutionRecord<RunSnapshot>;
type ChatRunStatus = "idle" | "running" | "cancelling";

export interface CompressionSettingsStore {
  load(): Promise<CompressionSettings>;
  save(settings: CompressionSettings): Promise<void>;
}

export interface ChatStore extends RunPersistence<RunSnapshot> {
  createConversation(): Conversation;
  listConversations(): Conversation[];
  conversation(id: string): ConversationDetail | undefined;
  history(id: string): ProviderMessage[];
  contextHistory(id: string): ContextHistory;
  latestInputAt(id: string): number | undefined;
  latestRequestUsage(id: string): TokenCounts | null;
  requestRecords(id: string): ModelRequestGroup[];
  requestRecord(id: string, recordId: string): ModelRequestDetail | undefined;
  runStatus(conversationId: string): ChatRunStatus | undefined;
  findRequest(conversationId: string, requestId: string): { run: RunRecord; input: SubmitMessage; userPrefix?: UserMessagePrefix; images?: ImageInfo[] } | undefined;
  startRun(run: Omit<RunRecord, "id">, input: SubmitMessage, prefix?: UserMessagePrefix, images?: ImageInfo[]): RunRecord;
  interruptRunning(): void;
}

export interface PersistentChatStore extends RunPersistence {
  entries(): PersistentChatDetail["entries"];
  history(): ProviderMessage[];
  contextHistory(): ContextHistory;
  latestInputAt(): number | undefined;
  latestRequestUsage(): TokenCounts | null;
  requestRecords(): ModelRequestGroup[];
  requestRecord(recordId: string): ModelRequestDetail | undefined;
  runStatus(): ChatRunStatus | undefined;
  activeRun(): ExecutionRecord | undefined;
  findRequest(requestId: string): { run: ExecutionRecord; text: string; userPrefix?: UserMessagePrefix; images?: ImageInfo[] } | undefined;
  startRun(run: Omit<ExecutionRecord, "id">, text: string, prefix?: UserMessagePrefix, images?: ImageInfo[]): ExecutionRecord;
  interruptRunning(): void;
}
