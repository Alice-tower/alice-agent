import { z } from "zod";

export const API_VERSION = 3;
export const API_VERSION_MISMATCH = "version-mismatch";
export const CLIENT_HEARTBEAT_INTERVAL_MS = 10_000;
export const DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS = 30;
export const DeveloperSettingsSchema = z.strictObject({ clientSessionTimeoutSeconds: z.number().int().min(20).max(300) });
export type DeveloperSettings = z.infer<typeof DeveloperSettingsSchema>;
export const CLIENT_SESSION_HEADER = "x-alice-session";
export const ClientSessionInputSchema = z.strictObject({ attemptId: z.uuid(), replaceOccupancyId: z.uuid().optional() });
export const ClientSessionResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("connected"), credential: z.string().regex(/^[a-f0-9]{64}$/), timeoutSeconds: DeveloperSettingsSchema.shape.clientSessionTimeoutSeconds }),
  z.object({ status: z.literal("occupied"), occupancyId: z.uuid() }),
]);
export type ClientSessionInput = z.infer<typeof ClientSessionInputSchema>;
export type ClientSessionResult = z.infer<typeof ClientSessionResultSchema>;
export const ErrorResponseSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const providerUrl = z.url().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}).transform(value => value.replace(/\/+$/, ""));
export const ProviderInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80), protocol: z.enum(["openai-chat", "deepseek"]), baseUrl: providerUrl,
  // Omitted on edit = retain; empty = remove; a value = replace. Never returned.
  apiKey: z.string().trim().max(8192).refine(value => !/[\r\n\0]/.test(value)).optional(),
  maxTokensField: z.enum(["both", "max_tokens", "max_completion_tokens"]),
});
export const ProviderDetailsSchema = ProviderInputSchema.omit({ apiKey: true }).extend({ id: z.uuid(), hasApiKey: z.boolean() });
export const ProviderTestInputSchema = ProviderInputSchema.omit({ name: true, maxTokensField: true });
export const ProviderListSchema = z.array(ProviderDetailsSchema);
export type ProviderInput = z.infer<typeof ProviderInputSchema>;
export type ProviderTestInput = z.infer<typeof ProviderTestInputSchema>;
export type ProviderDetails = z.infer<typeof ProviderDetailsSchema>;
export const ModelParametersSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647).optional(),
  thinkingEnabled: z.boolean().optional(),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  thinkingBudgetTokens: z.number().int().min(1).max(2_147_483_647).optional(),
  verbosity: z.enum(["low", "medium", "high"]).optional(),
}).refine(value => value.thinkingEnabled !== false || (value.reasoningEffort === undefined && value.thinkingBudgetTokens === undefined), {
  message: "关闭思考时，思考强度和思考预算必须留空。", path: ["thinkingEnabled"],
});
export const ModelPolicyInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80), providerId: z.uuid(), model: z.string().trim().min(1).max(256), parameters: ModelParametersSchema,
});
export const DeepSeekModelParametersSchema = ModelParametersSchema.refine(value => value.thinkingBudgetTokens === undefined && value.verbosity === undefined, {
  message: "DeepSeek 不支持配置思考 Token 预算和回答详略，请将它们留空。",
}).refine(value => value.reasoningEffort === undefined || ["low", "high", "max"].includes(value.reasoningEffort), {
  message: "DeepSeek 思考强度请选择 low、high 或 max。", path: ["reasoningEffort"],
}).refine(value => value.topP === undefined || value.topP > 0, {
  message: "DeepSeek 的 top_p 必须大于 0。", path: ["topP"],
});
export const ModelPolicySchema = ModelPolicyInputSchema.extend({ id: z.uuid() });
export const ModelUsageSchema = z.enum(["default", "chat", "title"]);
export const ModelUsageInputSchema = z.strictObject({ primaryPolicyId: z.uuid().nullable() });
export const ModelUsageDetailsSchema = ModelUsageInputSchema.extend({ usage: ModelUsageSchema });
export const ModelSettingsSchema = z.object({
  providers: ProviderListSchema, policies: z.array(ModelPolicySchema), usages: z.array(ModelUsageDetailsSchema),
});
export const PolicySnapshotSchema = ModelPolicySchema.extend({ providerName: z.string(), maxTokensField: z.enum(["both", "max_tokens", "max_completion_tokens"]) });
export type ModelParameters = z.infer<typeof ModelParametersSchema>;
export type ModelPolicyInput = z.infer<typeof ModelPolicyInputSchema>;
export type ModelPolicy = z.infer<typeof ModelPolicySchema>;
export type ModelUsage = z.infer<typeof ModelUsageSchema>;
export type ModelUsageInput = z.infer<typeof ModelUsageInputSchema>;
export type ModelSettings = z.infer<typeof ModelSettingsSchema>;
export type PolicySnapshot = z.infer<typeof PolicySnapshotSchema>;
const PolicyReferenceSchema = z.object({ id: z.uuid(), name: z.string() });
export const ServerInfoSchema = z.object({
  version: z.literal(API_VERSION),
  chatPolicy: PolicyReferenceSchema.nullable(),
  mainPolicy: PolicyReferenceSchema.nullable(),
  tools: z.array(z.string()),
});
export const ModelsSchema = z.array(z.object({ id: z.string(), name: z.string() }));
export const ConversationSchema = z.object({ id: z.uuid(), title: z.string(), createdAt: z.number(), updatedAt: z.number() });
export const ConversationsSchema = z.array(ConversationSchema);
export const RunIdSchema = z.string().regex(/^[1-9]\d{0,15}$/).refine(id => Number.isSafeInteger(Number(id)));
export const RunStatusSchema = z.enum(["running", "cancelling", "completed", "failed", "cancelled", "limited", "interrupted"]);
export function isRunActive(status: z.infer<typeof RunStatusSchema> | undefined): boolean {
  return status === "running" || status === "cancelling";
}
export const RunContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), turn: z.number().int().positive(), index: z.number().int().nonnegative(), text: z.string(), incomplete: z.literal(true).optional() }),
  z.object({ type: z.literal("reasoning"), turn: z.number().int().positive(), index: z.number().int().nonnegative(), text: z.string(), incomplete: z.literal(true).optional() }),
  z.object({
    type: z.literal("tool"), callId: z.string(), name: z.string(), arguments: z.string(),
    status: z.enum(["running", "completed", "failed", "skipped", "unknown"]), output: z.string().optional(),
    registeredAt: z.number().optional(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  }),
]);
export const ExecutionSnapshotSchema = z.object({
  id: RunIdSchema, requestId: z.string(), providerId: z.string(), model: z.string(),
  policy: PolicySnapshotSchema.optional(),
  status: RunStatusSchema, turns: z.number(),
  activity: z.discriminatedUnion("type", [
    z.object({ type: z.literal("thinking"), turn: z.number().int().positive() }),
    z.object({ type: z.literal("tool"), callId: z.string(), name: z.string() }),
  ]).optional(),
  content: z.array(RunContentSchema),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  // updatedAt is a monotonic snapshot ordering marker; use the phase timestamps for elapsed time.
  createdAt: z.number(), updatedAt: z.number(),
  messageCreatedAt: z.number().optional(), firstOutputAt: z.number().optional(), finishedAt: z.number().optional(),
});
export const RunSchema = ExecutionSnapshotSchema.extend({ conversationId: ConversationSchema.shape.id });
const messageFields = { id: z.string(), createdAt: z.number(), runId: RunIdSchema };
export const ChatMessageSchema = z.discriminatedUnion("role", [
  z.object({ ...messageFields, role: z.literal("user"), text: z.string() }),
  z.object({ ...messageFields, role: z.literal("assistant") }),
]);
export const ConversationDetailSchema = z.object({
  conversation: ConversationSchema, messages: z.array(ChatMessageSchema), runs: z.array(RunSchema),
});
export const PersistentChatEntrySchema = z.object({ text: z.string(), run: ExecutionSnapshotSchema });
export const PersistentChatDetailSchema = z.object({ entries: z.array(PersistentChatEntrySchema) });
export const SubmitMessageSchema = z.strictObject({
  requestId: z.uuid(), text: z.string().trim().min(1).max(32_000),
});
export type ServerInfo = z.infer<typeof ServerInfoSchema>;
export type Conversation = z.infer<typeof ConversationSchema>;
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;
export type PersistentChatDetail = z.infer<typeof PersistentChatDetailSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ExecutionSnapshot = z.infer<typeof ExecutionSnapshotSchema>;
export type RunSnapshot = z.infer<typeof RunSchema>;
export type SubmitMessage = z.infer<typeof SubmitMessageSchema>;
