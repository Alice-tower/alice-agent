import { z } from "zod";
import { RunIdSchema } from "../api/contracts.ts";
import type { DeveloperSettings, ModelSettings, ModelPolicyInput, ModelPolicy, ModelUsage, ModelUsageInput, Conversation, ConversationDetail, ExecutionSnapshot, PersistentChatDetail, PersistentChatSubmission, ProviderDetails, ProviderInput, ProviderTestInput, RunSubmission, ServerInfo, SubmitMessage } from "../api/contracts.ts";
import type { SystemPromptInput, ContextCatalogEdit, ContextCatalogItem, ContextPreview, ContextPreviewInput, ContextProfile, ContextSelection, ContextUsage } from "../api/contracts.ts";
import type { ImageInfo, CompressionSettings, ModelRequestDetail, ModelRequestGroup, ModelRequestScope, TokenCounts } from "../api/contracts.ts";
import type { ScheduledTaskPlan, ScheduledTaskPlanInput, ScheduledTaskPlanPage, ScheduledTaskPlanQuery, ScheduledTaskRun, ScheduledTaskRunPage, ScheduledTaskRunQuery, ScheduledTaskSummary, ScheduledTaskUpcoming } from "../api/scheduled-tasks.ts";

export interface ConnectionInput { baseUrl: string; token: string }
export interface ConnectionState { state: "connected" | "disconnected" | "reconnecting"; message?: string }
export type BridgeResult<T> = { ok: true; value: T } | { ok: false; error: string };
export type ConnectResult = { status: "connected"; info: ServerInfo } | { status: "occupied"; occupancyId: string };
export const RunReferenceSchema = z.strictObject({ scope: z.enum(["conversation", "persistent-chat"]), id: RunIdSchema });
export type RunReference = z.infer<typeof RunReferenceSchema>;
export type RunUpdate = { scope: RunReference["scope"]; run: ExecutionSnapshot };

/** Only these capabilities are available to the isolated renderer. */
export interface DesktopBridge {
  settings(): Promise<BridgeResult<{ baseUrl: string; configured: boolean; error?: string }>>;
  restore(): Promise<BridgeResult<ConnectResult | undefined>>;
  connect(input: ConnectionInput): Promise<BridgeResult<ConnectResult>>;
  takeover(occupancyId: string): Promise<BridgeResult<ConnectResult>>;
  cancelConnect(): Promise<BridgeResult<void>>;
  close(): Promise<BridgeResult<void>>;
  copyText(text: string): Promise<BridgeResult<void>>;
  openExternal(url: string): Promise<BridgeResult<void>>;
  models(providerId: string): Promise<BridgeResult<{ id: string; name: string }[]>>;
  info(): Promise<BridgeResult<ServerInfo>>;
  developerSettings(): Promise<BridgeResult<DeveloperSettings>>;
  saveDeveloperSettings(input: DeveloperSettings): Promise<BridgeResult<DeveloperSettings>>;
  compressionSettings(): Promise<BridgeResult<CompressionSettings>>;
  saveCompressionSettings(input: CompressionSettings): Promise<BridgeResult<CompressionSettings>>;
  contextCatalog(): Promise<BridgeResult<ContextCatalogItem[]>>;
  createSystemPrompt(input: SystemPromptInput): Promise<BridgeResult<ContextCatalogItem>>;
  deleteSystemPrompt(id: string): Promise<BridgeResult<Record<string, never>>>;
  saveContextCatalogItem(id: string, input: ContextCatalogEdit): Promise<BridgeResult<ContextCatalogItem>>;
  saveContextCatalogOrder(kind: ContextCatalogItem["kind"], itemIds: string[]): Promise<BridgeResult<ContextCatalogItem[]>>;
  contextProfile(usage: ContextUsage): Promise<BridgeResult<ContextProfile>>;
  saveContextProfile(usage: ContextUsage, input: ContextSelection): Promise<BridgeResult<ContextProfile>>;
  contextPreview(input: ContextPreviewInput): Promise<BridgeResult<ContextPreview>>;
  modelSettings(): Promise<BridgeResult<ModelSettings>>;
  savePolicy(input: ModelPolicyInput, id?: string): Promise<BridgeResult<ModelPolicy>>;
  deletePolicy(id: string): Promise<BridgeResult<Record<string, never>>>;
  setUsage(usage: ModelUsage, input: ModelUsageInput): Promise<BridgeResult<Record<string, never>>>;
  providers(): Promise<BridgeResult<ProviderDetails[]>>;
  saveProvider(input: ProviderInput, id?: string): Promise<BridgeResult<ProviderDetails>>;
  deleteProvider(id: string): Promise<BridgeResult<Record<string, never>>>;
  testProvider(input: ProviderTestInput, id?: string): Promise<BridgeResult<{ id: string; name: string }[]>>;
  conversations(): Promise<BridgeResult<Conversation[]>>;
  createConversation(): Promise<BridgeResult<Conversation>>;
  conversation(id: string): Promise<BridgeResult<ConversationDetail>>;
  latestRequestUsage(scope: ModelRequestScope): Promise<BridgeResult<TokenCounts | null>>;
  requestRecords(scope: ModelRequestScope): Promise<BridgeResult<ModelRequestGroup[]>>;
  requestRecord(scope: ModelRequestScope, id: string): Promise<BridgeResult<ModelRequestDetail>>;
  scheduledTaskSummary(): Promise<BridgeResult<ScheduledTaskSummary>>;
  scheduledTaskUpcoming(): Promise<BridgeResult<ScheduledTaskUpcoming>>;
  scheduledTaskRuns(query: ScheduledTaskRunQuery): Promise<BridgeResult<ScheduledTaskRunPage>>;
  scheduledTaskRun(id: string): Promise<BridgeResult<ScheduledTaskRun>>;
  scheduledTaskPlans(query: ScheduledTaskPlanQuery): Promise<BridgeResult<ScheduledTaskPlanPage>>;
  saveScheduledTaskPlan(input: ScheduledTaskPlanInput, id?: string): Promise<BridgeResult<ScheduledTaskPlan>>;
  enableScheduledTaskPlan(id: string, enabled: boolean): Promise<BridgeResult<ScheduledTaskPlan>>;
  acknowledgeScheduledTaskFailures(ids: string[]): Promise<BridgeResult<ScheduledTaskSummary>>;
  retryScheduledTaskRun(id: string, requestId: string): Promise<BridgeResult<ScheduledTaskRun>>;
  uploadImage(bytes: ArrayBuffer): Promise<BridgeResult<ImageInfo>>;
  readImage(id: string): Promise<BridgeResult<ArrayBuffer>>;
  submit(id: string, message: SubmitMessage): Promise<BridgeResult<RunSubmission>>;
  persistentChat(): Promise<BridgeResult<PersistentChatDetail>>;
  submitPersistentChat(message: SubmitMessage): Promise<BridgeResult<PersistentChatSubmission>>;
  cancel(target: RunReference): Promise<BridgeResult<ExecutionSnapshot>>;
  watch(target?: RunReference): Promise<BridgeResult<void>>;
  onRun(handler: (update: RunUpdate) => void): () => void;
  onConnection(handler: (state: ConnectionState) => void): () => void;
}
