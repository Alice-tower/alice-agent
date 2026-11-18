import type { ModelSettings, ModelPolicyInput, ModelPolicy, ModelUsage, ModelUsageInput, Conversation, ConversationDetail, ProviderDetails, ProviderInput, RunSnapshot, ServerInfo, SubmitMessage } from "../api/contracts.ts";

export interface ConnectionInput { baseUrl: string; token: string }
export interface ConnectionState { state: "connected" | "disconnected" | "reconnecting"; message?: string }
export type BridgeResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Only these capabilities are available to the isolated renderer. */
export interface DesktopBridge {
  settings(): Promise<BridgeResult<{ baseUrl: string; configured: boolean; error?: string }>>;
  restore(): Promise<BridgeResult<ServerInfo | undefined>>;
  connect(input: ConnectionInput): Promise<BridgeResult<ServerInfo>>;
  models(providerId: string): Promise<BridgeResult<{ id: string; name: string }[]>>;
  info(): Promise<BridgeResult<ServerInfo>>;
  modelSettings(): Promise<BridgeResult<ModelSettings>>;
  savePolicy(input: ModelPolicyInput, id?: string): Promise<BridgeResult<ModelPolicy>>;
  deletePolicy(id: string): Promise<BridgeResult<Record<string, never>>>;
  setUsage(usage: ModelUsage, input: ModelUsageInput): Promise<BridgeResult<Record<string, never>>>;
  providers(): Promise<BridgeResult<ProviderDetails[]>>;
  saveProvider(input: ProviderInput, id?: string): Promise<BridgeResult<ProviderDetails>>;
  deleteProvider(id: string): Promise<BridgeResult<Record<string, never>>>;
  testProvider(input: ProviderInput, id?: string): Promise<BridgeResult<{ id: string; name: string }[]>>;
  conversations(): Promise<BridgeResult<Conversation[]>>;
  createConversation(): Promise<BridgeResult<Conversation>>;
  conversation(id: string): Promise<BridgeResult<ConversationDetail>>;
  submit(id: string, message: SubmitMessage): Promise<BridgeResult<RunSnapshot>>;
  cancel(id: string): Promise<BridgeResult<RunSnapshot>>;
  watch(id: string): Promise<BridgeResult<void>>;
  onRun(handler: (run: RunSnapshot) => void): () => void;
  onConnection(handler: (state: ConnectionState) => void): () => void;
}
