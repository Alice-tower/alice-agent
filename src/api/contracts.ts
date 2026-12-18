import { z } from "zod";
import { ImageInfoSchema, MessageImagesSchema, UserImageIdsSchema } from "./images.ts";
import { MAX_MESSAGE_TEXT_BYTES, MessageBodySchema, MessageTextSchema } from "./message-text.ts";
import { ScheduledTaskSourceSchema } from "./scheduled-tasks.ts";

export { MAX_MESSAGE_TEXT_BYTES, MessageBodySchema, MessageTextSchema } from "./message-text.ts";

export * from "./images.ts";

export const API_VERSION = 27;
export const API_VERSION_MISMATCH = "version-mismatch";
export const CLIENT_HEARTBEAT_INTERVAL_MS = 10_000;
export const DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS = 30;
export const DeveloperSettingsSchema = z.strictObject({ clientSessionTimeoutSeconds: z.number().int().min(20).max(300) });
export type DeveloperSettings = z.infer<typeof DeveloperSettingsSchema>;
export const TOKENS_PER_K = 1_000;
export const DEFAULT_COMPRESSION_THRESHOLD = 128 * TOKENS_PER_K;
export const MAX_COMPRESSION_K = 1024;
export const CompressionSettingsSchema = z.strictObject({
  thresholdTokens: z.number().int().min(TOKENS_PER_K).max(MAX_COMPRESSION_K * TOKENS_PER_K).multipleOf(TOKENS_PER_K),
});
export type CompressionSettings = z.infer<typeof CompressionSettingsSchema>;
export const ContextUsageSchema = z.enum(["session-chat", "persistent-chat", "scheduled-task"]);
export const ContextItemIdSchema = z.string().max(128).regex(/^[a-z][a-z0-9.-]*$/);
export const ContextCatalogKindSchema = z.enum(["system-prompt", "conversation-history", "user-prefix", "tool"]);
export const ContextCatalogOrderSchema = z.strictObject({ itemIds: z.array(ContextItemIdSchema).min(1) });
const encoder = new TextEncoder();
export const SystemPromptInputSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(80).refine(value => value.isWellFormed()),
  content: z.string().refine(value => value.isWellFormed() && value.trim().length > 0, "请输入有效的提示词正文。")
    .refine(value => encoder.encode(value).byteLength <= MAX_MESSAGE_TEXT_BYTES, `提示词正文最多为 ${MAX_MESSAGE_TEXT_BYTES / 1024} KiB（UTF-8）。`),
});
export type SystemPromptInput = z.infer<typeof SystemPromptInputSchema>;
export const ContextCatalogEditSchema = SystemPromptInputSchema.partial({ content: true }).extend({
  sortOrder: z.number().int().optional(),
});
const catalogMetadata = z.strictObject({
  id: ContextItemIdSchema, kind: ContextCatalogKindSchema,
  displayName: SystemPromptInputSchema.shape.displayName,
  configType: z.enum(["boolean", "integer", "string"]),
  sortOrder: z.number().int(),
});
export const ContextCatalogItemSchema = z.discriminatedUnion("kind", [
  catalogMetadata.extend({
    kind: z.literal("system-prompt"), configType: z.literal("boolean"), content: SystemPromptInputSchema.shape.content,
  }),
  catalogMetadata.extend({ kind: ContextCatalogKindSchema.exclude(["system-prompt", "conversation-history"]) }),
  catalogMetadata.extend({ id: z.literal("rule.history"), kind: z.literal("conversation-history"), configType: z.literal("boolean"), sortOrder: z.never().optional() }),
]);
export const ContextConfigValueSchema = z.union([z.boolean(), z.number().int(), z.string()]);
const retention = z.union([z.literal("all"), z.literal("placeholder"), z.int().positive()]);
export const HistorySettingsSchema = z.strictObject({ enabled: z.boolean(), userImages: retention, toolImages: retention });
export type HistorySettings = z.infer<typeof HistorySettingsSchema>;
const imageCounts = z.strictObject({ full: z.int().nonnegative(), placeholders: z.int().nonnegative(), missing: z.int().nonnegative() });
export type HistoryImageCounts = z.infer<typeof imageCounts>;
export const ContextSelectionSchema = z.strictObject({
  items: z.record(ContextItemIdSchema, ContextConfigValueSchema).refine(items => !Object.hasOwn(items, "rule.history")),
  history: HistorySettingsSchema.optional(),
});
export const ContextProfileSchema = ContextSelectionSchema.extend({ usage: ContextUsageSchema, history: HistorySettingsSchema });
export type ContextUsage = z.infer<typeof ContextUsageSchema>;
export type ContextCatalogEdit = z.infer<typeof ContextCatalogEditSchema>;
export type ContextCatalogItem = z.infer<typeof ContextCatalogItemSchema>;
export type ContextConfigValue = z.infer<typeof ContextConfigValueSchema>;
export type ContextSelection = z.infer<typeof ContextSelectionSchema>;
export type ContextProfile = z.infer<typeof ContextProfileSchema>;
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
const ChatProviderInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80), protocol: z.enum(["openai-chat", "deepseek"]), baseUrl: providerUrl,
  // Omitted on edit = retain; empty = remove; a value = replace. Never returned.
  apiKey: z.string().trim().max(8192).refine(value => !/[\r\n\0]/.test(value)).optional(),
  maxTokensField: z.enum(["both", "max_tokens", "max_completion_tokens"]),
});
export const DEFAULT_VERTEX_LOCATION = "global";
export const VertexLocationSchema = z.string().trim().max(63).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).default(DEFAULT_VERTEX_LOCATION);
export const VertexProjectIdSchema = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
const VertexProviderInputSchema = z.strictObject({
  name: ChatProviderInputSchema.shape.name,
  protocol: z.literal("google-vertex"),
  location: VertexLocationSchema,
  // Omit to retain the existing credential. Supplied text is stored as pasted.
  serviceAccountJson: z.string().max(65_536).optional(),
});
export const ChatProviderDetailsSchema = ChatProviderInputSchema.omit({ apiKey: true }).extend({ id: z.uuid(), hasApiKey: z.boolean() });
export const VertexProviderDetailsSchema = VertexProviderInputSchema.omit({ serviceAccountJson: true }).extend({
  id: z.uuid(), projectId: VertexProjectIdSchema, hasServiceAccountJson: z.literal(true),
});
export const ProviderInputSchema = z.discriminatedUnion("protocol", [ChatProviderInputSchema, VertexProviderInputSchema]);
export const ProviderDetailsSchema = z.discriminatedUnion("protocol", [ChatProviderDetailsSchema, VertexProviderDetailsSchema]);
export const ProviderTestInputSchema = z.discriminatedUnion("protocol", [
  ChatProviderInputSchema.omit({ name: true, maxTokensField: true }), VertexProviderInputSchema.omit({ name: true }),
]);
export const ProviderListSchema = z.array(ProviderDetailsSchema);
export type ProviderInput = z.infer<typeof ProviderInputSchema>;
export type ProviderTestInput = z.infer<typeof ProviderTestInputSchema>;
export type ProviderDetails = z.infer<typeof ProviderDetailsSchema>;

const VertexSafetySettingSchema = z.strictObject({
  category: z.enum([
    "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH",
    "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT",
  ]),
  threshold: z.enum(["BLOCK_LOW_AND_ABOVE", "BLOCK_MEDIUM_AND_ABOVE", "BLOCK_ONLY_HIGH", "BLOCK_NONE", "OFF"]),
  method: z.enum(["PROBABILITY", "SEVERITY"]).optional(),
});
export type VertexSafetySetting = z.infer<typeof VertexSafetySettingSchema>;
export const VertexSafetySettingsSchema = z.array(VertexSafetySettingSchema)
  .max(VertexSafetySettingSchema.shape.category.options.length)
  .refine(settings => new Set(settings.map(setting => setting.category)).size === settings.length, "内容安全过滤类别不能重复。");

export const ModelParametersSchema = z.strictObject({
  maxOutputTokens: z.number().int().min(1).max(2_147_483_647).optional(),
  thinkingEnabled: z.boolean().optional(),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  includeThoughts: z.boolean().optional(),
  vertexSafetySettings: VertexSafetySettingsSchema.optional(),
  thinkingBudgetTokens: z.number().int().min(1).max(2_147_483_647).optional(),
  verbosity: z.enum(["low", "medium", "high"]).optional(),
}).refine(value => value.thinkingEnabled !== false || (value.reasoningEffort === undefined && value.thinkingBudgetTokens === undefined), {
  message: "关闭思考时，思考强度和思考预算必须留空。", path: ["thinkingEnabled"],
});
export const ModelPolicyInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(80), providerId: z.uuid(), model: z.string().trim().min(1).max(256), parameters: ModelParametersSchema,
});
export const ChatModelParametersSchema = ModelParametersSchema.refine(value => value.includeThoughts === undefined, {
  message: "仅 Google Vertex AI 支持配置返回思考摘要。", path: ["includeThoughts"],
}).refine(value => value.vertexSafetySettings === undefined, {
  message: "仅 Google Vertex AI 支持配置内容安全过滤。", path: ["vertexSafetySettings"],
});
export const DeepSeekModelParametersSchema = ChatModelParametersSchema.refine(value => value.thinkingBudgetTokens === undefined && value.verbosity === undefined, {
  message: "DeepSeek 不支持配置思考 Token 预算和回答详略，请将它们留空。",
}).refine(value => value.reasoningEffort === undefined || ["low", "high", "max"].includes(value.reasoningEffort), {
  message: "DeepSeek 思考强度请选择 low、high 或 max。", path: ["reasoningEffort"],
});
const vertexStandardThinkingEfforts = ["low", "medium", "high"] as const;
const vertexExtendedThinkingEfforts = [...vertexStandardThinkingEfforts, "xhigh"] as const;
export type VertexThinkingEffort = (typeof vertexExtendedThinkingEfforts)[number];

export function vertexThinkingEfforts(model: string): readonly VertexThinkingEffort[] {
  return /^gemini-4-(?:hydrogen|neon(?:-cyber-permissive)?)(?:-\d+)?$/.test(model)
    ? vertexExtendedThinkingEfforts : vertexStandardThinkingEfforts;
}

const VertexModelParametersSchema = ModelParametersSchema.refine(value =>
  value.thinkingEnabled === undefined && value.thinkingBudgetTokens === undefined && value.verbosity === undefined, {
  message: "Vertex AI 支持配置思考强度，请将思考开关、思考预算和回答详略留空。",
});

export function vertexModelParametersSchema(model: string) {
  const levels = vertexThinkingEfforts(model);
  return VertexModelParametersSchema.safeExtend({
    reasoningEffort: z.enum(levels, { error: `所选 Vertex 模型的思考强度可选 ${levels.join("、")}。` }).optional(),
  });
}
export const ModelPolicySchema = ModelPolicyInputSchema.extend({ id: z.uuid() });
export const ModelUsageSchema = z.enum(["chat", "persistent-chat"]);
export const ModelUsageInputSchema = z.strictObject({ primaryPolicyId: z.uuid().nullable() });
export const ModelUsageDetailsSchema = ModelUsageInputSchema.extend({ usage: ModelUsageSchema });
export const ModelSettingsSchema = z.object({
  providers: ProviderListSchema, policies: z.array(ModelPolicySchema), usages: z.array(ModelUsageDetailsSchema),
});
export const PolicySnapshotSchema = ModelPolicySchema.extend({ providerName: z.string(), maxTokensField: ChatProviderInputSchema.shape.maxTokensField.optional() });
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
  persistentChatPolicy: PolicyReferenceSchema.nullable(),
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
    image: ImageInfoSchema.optional(),
    registeredAt: z.number().optional(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  }),
]);
const tokenCount = z.number().int().nonnegative().nullable();
export const TokenCountsSchema = z.strictObject({
  inputTokens: tokenCount, outputTokens: tokenCount, totalTokens: tokenCount,
  cachedInputTokens: tokenCount, reasoningTokens: tokenCount,
});
export type TokenCounts = z.infer<typeof TokenCountsSchema>;
export const RunUsageSchema = TokenCountsSchema.extend({
  requestCount: z.number().int().positive(),
  // Fields with a known subtotal but missing reports from one or more sends.
  partial: z.array(TokenCountsSchema.keyof()),
});
export type RunUsage = z.infer<typeof RunUsageSchema>;

export const ExecutionSnapshotSchema = z.object({
  scheduledTask: ScheduledTaskSourceSchema.optional(),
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
  usage: RunUsageSchema.optional(),
});
export const RunSchema = ExecutionSnapshotSchema.extend({ conversationId: ConversationSchema.shape.id });
const UserMessagePrefixPartSchema = z.strictObject({
  ruleId: ContextItemIdSchema,
  displayName: ContextCatalogEditSchema.shape.displayName.optional(),
  position: z.number().int().nonnegative(),
  data: z.record(z.string(), z.json()),
});
export const UserMessagePrefixSchema = z.strictObject({
  temporary: z.array(UserMessagePrefixPartSchema), permanent: z.array(UserMessagePrefixPartSchema),
});
export type UserMessagePrefixPart = z.infer<typeof UserMessagePrefixPartSchema>;
export type UserMessagePrefix = z.infer<typeof UserMessagePrefixSchema>;
const inputFields = { userPrefix: UserMessagePrefixSchema.optional(), images: MessageImagesSchema.optional() };
export const RunSubmissionSchema = RunSchema.extend(inputFields);
export const PersistentChatSubmissionSchema = ExecutionSnapshotSchema.extend(inputFields);
const messageFields = { id: z.string(), createdAt: z.number(), runId: RunIdSchema };
export const ChatMessageSchema = z.discriminatedUnion("role", [
  z.object({ ...messageFields, ...inputFields, role: z.literal("user"), text: z.string() }),
  z.object({ ...messageFields, role: z.literal("assistant") }),
]);
export const ConversationDetailSchema = z.object({
  conversation: ConversationSchema, messages: z.array(ChatMessageSchema), runs: z.array(RunSchema),
});
export const PersistentChatEntrySchema = z.object({ text: z.string(), ...inputFields, run: ExecutionSnapshotSchema });
export const PersistentChatDetailSchema = z.object({ entries: z.array(PersistentChatEntrySchema) });
export const SubmitMessageSchema = z.strictObject({
  requestId: z.uuid(),
  text: MessageBodySchema.default(""),
  imageIds: UserImageIdsSchema.optional(),
}).refine(input => input.text.length > 0 || input.imageIds !== undefined, "请输入消息正文或选择图片。");
export type ServerInfo = z.infer<typeof ServerInfoSchema>;
export type Conversation = z.infer<typeof ConversationSchema>;
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;
export type PersistentChatDetail = z.infer<typeof PersistentChatDetailSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ExecutionSnapshot = z.infer<typeof ExecutionSnapshotSchema>;
export type RunSnapshot = z.infer<typeof RunSchema>;
export type RunSubmission = z.infer<typeof RunSubmissionSchema>;
export type PersistentChatSubmission = z.infer<typeof PersistentChatSubmissionSchema>;
export type SubmitMessage = z.infer<typeof SubmitMessageSchema>;

const ContextPreviewTargetSchema = ContextSelectionSchema.extend({
  usage: ContextUsageSchema,
  conversationId: ConversationSchema.shape.id.optional(),
  scheduledPlanId: ScheduledTaskSourceSchema.shape.planId.optional(),
});
export const ContextPreviewInputSchema = z.union([
  ContextPreviewTargetSchema.extend({ itemId: ContextItemIdSchema, userMessage: z.never().optional() }),
  ContextPreviewTargetSchema.extend({ itemId: z.never().optional(), userMessage: MessageTextSchema.optional() }),
]);
export const ContextPreviewSchema = z.strictObject({
  evaluatedAt: z.number().int().nonnegative(),
  targetLabel: z.string().optional(),
  userMessage: z.string().optional(),
  sections: z.array(catalogMetadata.pick({ id: true, kind: true, displayName: true }).extend({
    value: ContextConfigValueSchema,
    status: z.enum(["applied", "disabled", "no-content", "target-required", "gap-not-met"]),
    text: z.string().optional(),
    lifetime: z.enum(["temporary", "permanent"]).optional(),
    imageCounts: imageCounts.optional(), images: z.array(ImageInfoSchema).optional(),
  })),
});
export type ContextPreviewInput = z.infer<typeof ContextPreviewInputSchema>;
export type ContextPreview = z.infer<typeof ContextPreviewSchema>;

export const ModelRequestScopeSchema = z.union([ConversationSchema.shape.id, z.literal("persistent-chat")]);
export type ModelRequestScope = z.infer<typeof ModelRequestScopeSchema>;

const ContextAssemblySchema = z.strictObject({
  rules: z.array(catalogMetadata.pick({ id: true, kind: true, displayName: true }).extend({
    value: ContextConfigValueSchema,
    applied: z.boolean(),
  }).strict()),
  history: HistorySettingsSchema.extend({ imageCounts }).optional(),
  historyMessages: z.number().int().nonnegative(),
  historyRuns: z.array(z.strictObject({ runId: RunIdSchema, inputPreview: z.string(), messageCount: z.number().int().positive() })),
  userPrefix: z.array(z.strictObject({
    ruleId: ContextItemIdSchema, lifetime: z.enum(["temporary", "permanent"]), data: z.record(z.string(), z.json()),
  })),
  inputGap: z.strictObject({ thresholdMs: z.number().int().positive(), previousInputAt: z.number().optional(), elapsedMs: z.number().optional() }).optional(),
});
export type ContextAssembly = z.infer<typeof ContextAssemblySchema>;

const ModelRequestAssemblySchema = z.strictObject({
  initial: ContextAssemblySchema,
  policy: PolicySnapshotSchema,
  round: z.strictObject({
    messageRoles: z.array(z.enum(["system", "user", "assistant", "tool"])),
    tools: z.array(z.string()),
    toolResults: z.array(z.strictObject({ name: z.string(), toolCallId: z.string() })),
  }),
});
const ModelHttpRequestSchema = z.strictObject({ method: z.string(), url: z.url(), body: z.string() });
export type ModelHttpRequest = z.infer<typeof ModelHttpRequestSchema>;

export const ModelRequestSummarySchema = TokenCountsSchema.extend({
  id: RunIdSchema, runId: RunIdSchema, turn: z.number().int().positive(), createdAt: z.number(), model: z.string(),
  status: z.enum(["running", "completed", "limited", "failed", "cancelled", "interrupted", "unknown"]),
  finishedAt: z.number().nullable(),
});
export type ModelRequestSummary = z.infer<typeof ModelRequestSummarySchema>;
export const ModelRequestGroupsSchema = z.array(z.strictObject({
  runId: RunIdSchema, inputPreview: z.string(), inputCreatedAt: z.number(), requests: z.array(ModelRequestSummarySchema),
}));
export const ModelRequestDetailSchema = ModelRequestSummarySchema.extend({ assembly: ModelRequestAssemblySchema, request: ModelHttpRequestSchema });
export type ModelRequestDetail = z.infer<typeof ModelRequestDetailSchema>;
export type ModelRequestGroup = z.infer<typeof ModelRequestGroupsSchema>[number];
