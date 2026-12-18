import { z } from "zod";
import {
  API_VERSION, API_VERSION_MISMATCH, CLIENT_HEARTBEAT_INTERVAL_MS, DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS, CLIENT_SESSION_HEADER, ClientSessionResultSchema, DeveloperSettingsSchema,
  ConversationDetailSchema, ConversationSchema, ConversationsSchema, ErrorResponseSchema, ExecutionSnapshotSchema, isRunActive, PersistentChatDetailSchema,
  ModelsSchema, ModelSettingsSchema, ModelPolicyInputSchema, ModelPolicySchema, ModelUsageInputSchema, ProviderInputSchema, ProviderTestInputSchema, ProviderDetailsSchema, ProviderListSchema, RunSchema, ServerInfoSchema, SubmitMessageSchema,
  SystemPromptInputSchema, ContextCatalogEditSchema, ContextCatalogItemSchema, ContextCatalogKindSchema, ContextCatalogOrderSchema, ContextPreviewInputSchema, ContextPreviewSchema, ContextProfileSchema, ContextSelectionSchema,
  CompressionSettingsSchema, ModelRequestDetailSchema, ModelRequestGroupsSchema, TokenCountsSchema,
  ImageInfoSchema, ImageIdSchema, PersistentChatSubmissionSchema, RunSubmissionSchema,
} from "../api/contracts.ts";
import type { ClientSessionResult, DeveloperSettings, ExecutionSnapshot, ModelPolicyInput, ModelUsage, ModelUsageInput, ProviderInput, ProviderTestInput, SubmitMessage } from "../api/contracts.ts";
import type { SystemPromptInput, ContextCatalogEdit, ContextCatalogItem, ContextPreviewInput, ContextSelection, ContextUsage } from "../api/contracts.ts";
import type { CompressionSettings, ModelRequestScope } from "../api/contracts.ts";
import { ScheduledTaskPlanPageSchema, ScheduledTaskPlanSchema, ScheduledTaskRunPageSchema, ScheduledTaskRunSchema, ScheduledTaskSummarySchema, ScheduledTaskUpcomingSchema } from "../api/scheduled-tasks.ts";
import type { ScheduledTaskPlanInput, ScheduledTaskPlanQuery, ScheduledTaskRunQuery } from "../api/scheduled-tasks.ts";
import type { ConnectionInput, RunReference } from "./bridge.ts";

function runResource(target: RunReference) {
  const id = encodeURIComponent(target.id);
  return target.scope === "persistent-chat"
    ? { path: `/persistent-chat/runs/${id}`, schema: ExecutionSnapshotSchema }
    : { path: `/runs/${id}`, schema: RunSchema };
}

function requestRecordsPath(scope: ModelRequestScope) {
  const chatPath = scope === "persistent-chat" ? "/persistent-chat" : `/conversations/${encodeURIComponent(scope)}`;
  return `${chatPath}/request-records`;
}

const connectionSchema = z.strictObject({
  baseUrl: z.url(), token: z.string().min(1).max(8192).refine(value => !/[\r\n]/.test(value)),
});
export class ClientError extends Error {
  readonly kind: "connection" | "authentication" | "protocol" | "request" | "session" | "version";
  constructor(message: string, kind: ClientError["kind"] = "request") {
    super(message);
    this.name = "ClientError";
    this.kind = kind;
  }
}

export function validateConnection(input: unknown, allowInsecureLan = false): ConnectionInput {
  const parsed = connectionSchema.safeParse(input);
  if (!parsed.success) throw new ClientError("请填写有效的后端地址和访问令牌。");
  const url = new URL(parsed.data.baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(["https:"].includes(url.protocol) || (url.protocol === "http:" && (loopback || allowInsecureLan)))
    || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new ClientError("请使用本机 HTTP 地址或 HTTPS 后端地址，不要包含额外路径和凭据。");
  }
  return { baseUrl: url.origin, token: parsed.data.token };
}

export class BackendClient {
  readonly #connection: ConnectionInput;
  readonly #attemptId = crypto.randomUUID();
  readonly #lifetime = new AbortController();
  readonly #onDisconnect: (message: string) => void;
  readonly #now: () => number;
  #credential: string | undefined;
  #lastConfirmed = 0;
  #timeoutMs = DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS * 1_000;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeating = false;
  #released = false;

  constructor(input: ConnectionInput, allowInsecureLan = false, options: { onDisconnect?: (message: string) => void; now?: () => number } = {}) {
    this.#connection = validateConnection(input, allowInsecureLan);
    this.#onDisconnect = options.onDisconnect ?? (() => {});
    this.#now = options.now ?? (() => performance.now());
  }

  matches(input: ConnectionInput): boolean { return input.baseUrl === this.#connection.baseUrl && input.token === this.#connection.token; }
  get connected(): boolean { this.#assertLive(); return !!this.#credential; }

  async connect(replaceOccupancyId?: string): Promise<ClientSessionResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.#request("/client-session", ClientSessionResultSchema, "POST",
          { attemptId: this.#attemptId, ...(replaceOccupancyId ? { replaceOccupancyId } : {}) }, false);
        if (result.status === "connected") {
          this.#timeoutMs = result.timeoutSeconds * 1_000;
          this.#credential = result.credential;
          this.#lastConfirmed = this.#now();
          this.#armDeadline();
          if (!this.#heartbeatTimer) {
            this.#heartbeatTimer = setInterval(() => { void this.#heartbeat(); }, CLIENT_HEARTBEAT_INTERVAL_MS);
            this.#heartbeatTimer.unref();
          }
        }
        return result;
      } catch (error) {
        if (!(error instanceof ClientError) || error.kind !== "connection" || this.#lifetime.signal.aborted || attempt >= 2) throw error;
      }
    }
  }

  #assertLive(): void {
    if (this.#credential && this.#now() - this.#lastConfirmed >= this.#timeoutMs) {
      this.#invalidate(`已超过 ${this.#timeoutMs / 1_000} 秒未收到心跳确认，请重新连接。`);
    }
    if (this.#lifetime.signal.aborted) throw new ClientError("客户端连接已结束，请重新连接。", "session");
  }

  #armDeadline(): void {
    clearTimeout(this.#deadlineTimer);
    this.#deadlineTimer = setTimeout(() => {
      try { this.#assertLive(); } catch { return; }
      this.#armDeadline();
    }, Math.max(1, this.#timeoutMs - (this.#now() - this.#lastConfirmed)));
    this.#deadlineTimer.unref();
  }

  async #heartbeat(): Promise<void> {
    if (this.#heartbeating || !this.#credential || this.#lifetime.signal.aborted) return;
    this.#heartbeating = true;
    try {
      await this.#request("/client-session/heartbeat", z.strictObject({}), "POST", {});
      this.#assertLive();
      this.#lastConfirmed = this.#now();
      this.#armDeadline();
    } catch (error) {
      if (!(error instanceof ClientError)) throw error;
      if (["session", "authentication", "protocol"].includes(error.kind)) this.#invalidate(error.message);
    } finally { this.#heartbeating = false; }
  }

  #stop(): void {
    clearInterval(this.#heartbeatTimer); clearTimeout(this.#deadlineTimer);
    this.#heartbeatTimer = undefined; this.#deadlineTimer = undefined;
    this.#credential = undefined;
    this.#lifetime.abort();
  }

  #invalidate(message: string): void {
    if (this.#lifetime.signal.aborted) return;
    this.#stop();
    this.#onDisconnect(message);
  }

  async close(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    const credential = this.#credential;
    this.#stop();
    // Also cancel an attempt whose response was lost. A late acquisition cannot
    // resurrect it, and cancellation of an old attempt cannot release a new owner.
    try {
      const response = await fetch(`${this.#connection.baseUrl}/api/v${API_VERSION}/client-session/attempts/${this.#attemptId}`, {
        method: "DELETE", headers: { Authorization: `Bearer ${this.#connection.token}`, ...(credential ? { [CLIENT_SESSION_HEADER]: credential } : {}) },
        signal: AbortSignal.timeout(2_000), redirect: "error",
      });
      await response.body?.cancel();
    } catch (error) {
      // Release is best effort when the network is unavailable; the lease expires.
      if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
    }
  }

  async #request<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown, sessionRequired = true, signal?: AbortSignal): Promise<T> {
    return this.#fetch(path, async response => {
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) throw new ClientError("后端返回了不兼容的数据，请检查客户端与后端版本。", "protocol");
      return parsed.data;
    }, method, body, sessionRequired, signal);
  }

  async #fetch<T>(path: string, read: (response: Response) => Promise<T>, method = "GET", body?: unknown, sessionRequired = true, signal?: AbortSignal): Promise<T> {
    this.#assertLive();
    if (sessionRequired && !this.#credential) throw new ClientError("请先连接后端。", "session");
    try {
      const response = await fetch(`${this.#connection.baseUrl}/api/v${API_VERSION}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.#connection.token}`, ...(this.#credential ? { [CLIENT_SESSION_HEADER]: this.#credential } : {}), ...(body !== undefined ? { "Content-Type": body instanceof ArrayBuffer ? "application/octet-stream" : "application/json" } : {}) },
        ...(body !== undefined ? { body: body instanceof ArrayBuffer ? body : JSON.stringify(body) } : {}),
        signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(sessionRequired ? 15_000 : 5_000), ...(path.endsWith("/heartbeat") ? [AbortSignal.timeout(5_000)] : []), ...(signal ? [signal] : [])]), redirect: "error",
      });
      if (!response.ok) await this.#rejectResponse(response, path);
      const result = await read(response);
      this.#assertLive();
      return result;
    } catch (error) {
      if (error instanceof ClientError) {
        if (sessionRequired && (error.kind === "session" || error.kind === "authentication" || error.kind === "version")) {
          this.#invalidate(error.message);
        }
        throw error;
      }
      this.#assertLive();
      throw new ClientError("无法连接后端，请检查地址、后端运行状态和网络。", "connection");
    }
  }

  async #rejectResponse(response: Response, path: string): Promise<never> {
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new ClientError("访问令牌无效，请重新连接。", "authentication");
    }
    const payload = ErrorResponseSchema.safeParse(await response.json().catch(() => null));
    const code = payload.success ? payload.data.error.code : "";
    if (response.status === 410) {
      if (code === API_VERSION_MISMATCH) throw new ClientError("前后端协议版本不一致，请更新到相同版本后重新连接。", "version");
      throw new ClientError("客户端连接已失效，可能已被其他客户端接管，请重新连接。", "session");
    }
    if (payload.success && (path === "/images" || ["image-not-found", "invalid-image", "image-request-too-large", "request-conflict"].includes(code))) {
      throw new ClientError(payload.data.error.message);
    }
    if (path.startsWith("/scheduled-tasks/") && payload.success) throw new ClientError(payload.data.error.message);
    if (code === "model-configuration" && payload.success) throw new ClientError(payload.data.error.message);
    if (response.status === 502) {
      const messages: Record<string, string> = {
        authentication: "供应商拒绝了访问，请检查 API 密钥。", network: "无法连接模型供应商，请检查 API 地址与后端网络。",
        timeout: "模型供应商响应超时，请稍后重试。", protocol: "供应商返回了不兼容的数据，请检查 API 类型和地址。",
        "not-found": "供应商接口不存在，请检查 API 基础地址及其是否支持获取模型列表。", "rate-limit": "供应商请求过于频繁，请稍后重试。",
      };
      throw new ClientError(messages[code] ?? "模型供应商暂时无法完成请求，请检查配置。");
    }
    if (response.status === 409) throw new ClientError("此会话已有任务正在执行，请等待完成或停止任务。");
    if (response.status === 404) {
      if (code === "request-record-not-found" && payload.success) throw new ClientError(payload.data.error.message);
      if (path === "/client-session" || path === "/client-session/heartbeat") {
        throw new ClientError("后端不支持当前协议，请检查后端地址和前后端版本。", "version");
      }
      throw new ClientError("内容已不存在，请刷新会话列表。");
    }
    if (code === "invalid_request") throw new ClientError("请求内容不完整，请检查模型和消息。");
    throw new ClientError(`后端暂时无法完成请求（${response.status}）。`);
  }

  info() { return this.#request("/info", ServerInfoSchema); }
  #rememberTimeout(settings: DeveloperSettings): void {
    this.#assertLive();
    this.#timeoutMs = settings.clientSessionTimeoutSeconds * 1_000;
    this.#assertLive();
    this.#armDeadline();
  }
  async developerSettings() {
    const settings = await this.#request("/developer-settings", DeveloperSettingsSchema);
    this.#rememberTimeout(settings);
    return settings;
  }
  async saveDeveloperSettings(input: DeveloperSettings) {
    const settings = await this.#request("/developer-settings", DeveloperSettingsSchema, "PUT", DeveloperSettingsSchema.parse(input));
    this.#rememberTimeout(settings);
    return settings;
  }
  compressionSettings() { return this.#request("/compression-settings", CompressionSettingsSchema); }
  saveCompressionSettings(input: CompressionSettings) {
    return this.#request("/compression-settings", CompressionSettingsSchema, "PUT", CompressionSettingsSchema.parse(input));
  }
  contextCatalog() { return this.#request("/context/catalog", z.array(ContextCatalogItemSchema)); }
  createSystemPrompt(input: SystemPromptInput) {
    return this.#request("/context/catalog/system-prompts", ContextCatalogItemSchema, "POST", SystemPromptInputSchema.parse(input));
  }
  deleteSystemPrompt(id: string) {
    return this.#request(`/context/catalog/${encodeURIComponent(id)}`, z.strictObject({}), "DELETE");
  }
  async saveContextCatalogItem(id: string, input: ContextCatalogEdit) {
    const item = await this.#request(`/context/catalog/${encodeURIComponent(id)}`, ContextCatalogItemSchema, "PUT", ContextCatalogEditSchema.parse(input));
    if (item.id !== id) throw new ClientError("后端上下文目录数据不兼容。", "protocol");
    return item;
  }
  saveContextCatalogOrder(kind: ContextCatalogItem["kind"], itemIds: string[]) {
    const group = ContextCatalogKindSchema.parse(kind);
    const input = ContextCatalogOrderSchema.parse({ itemIds });
    return this.#request(`/context/catalog/groups/${group}`, z.array(ContextCatalogItemSchema), "PUT", input);
  }
  async contextProfile(usage: ContextUsage, input?: ContextSelection) {
    const profile = await this.#request(`/context/profiles/${usage}`, ContextProfileSchema, input ? "PUT" : "GET", input && ContextSelectionSchema.parse(input));
    if (profile.usage !== usage) throw new ClientError("后端上下文配置数据不兼容。", "protocol");
    return profile;
  }
  saveContextProfile(usage: ContextUsage, input: ContextSelection) { return this.contextProfile(usage, input); }
  contextPreview(input: ContextPreviewInput) {
    return this.#request("/context/preview", ContextPreviewSchema, "POST", ContextPreviewInputSchema.parse(input));
  }
  modelSettings() { return this.#request("/model-settings", ModelSettingsSchema); }
  savePolicy(input: ModelPolicyInput, id?: string) {
    return this.#request(id ? `/model-policies/${encodeURIComponent(id)}` : "/model-policies", ModelPolicySchema, id ? "PUT" : "POST", ModelPolicyInputSchema.parse(input));
  }
  deletePolicy(id: string) { return this.#request(`/model-policies/${encodeURIComponent(id)}`, z.strictObject({}), "DELETE"); }
  setUsage(usage: ModelUsage, input: ModelUsageInput) { return this.#request(`/model-usages/${usage}`, z.strictObject({}), "PUT", ModelUsageInputSchema.parse(input)); }
  providers() { return this.#request("/providers", ProviderListSchema); }
  saveProvider(input: ProviderInput, id?: string) {
    return this.#request(id ? `/providers/${encodeURIComponent(id)}` : "/providers", ProviderDetailsSchema, id ? "PUT" : "POST", ProviderInputSchema.parse(input));
  }
  deleteProvider(id: string) { return this.#request(`/providers/${encodeURIComponent(id)}`, z.strictObject({}), "DELETE"); }
  testProvider(input: ProviderTestInput, id?: string) {
    return this.#request(id ? `/providers/${encodeURIComponent(id)}/test` : "/providers/test", ModelsSchema, "POST", ProviderTestInputSchema.parse(input));
  }
  models(providerId: string) { return this.#request(`/providers/${encodeURIComponent(providerId)}/models`, ModelsSchema); }
  conversations() { return this.#request("/conversations", ConversationsSchema); }
  createConversation() { return this.#request("/conversations", ConversationSchema, "POST", {}); }
  conversation(id: string) { return this.#request(`/conversations/${encodeURIComponent(id)}`, ConversationDetailSchema); }
  latestRequestUsage(scope: ModelRequestScope) {
    return this.#request(`${requestRecordsPath(scope)}/latest-usage`, TokenCountsSchema.nullable());
  }
  requestRecords(scope: ModelRequestScope) { return this.#request(requestRecordsPath(scope), ModelRequestGroupsSchema); }
  requestRecord(scope: ModelRequestScope, id: string) {
    return this.#request(`${requestRecordsPath(scope)}/${encodeURIComponent(id)}`, ModelRequestDetailSchema);
  }
  scheduledTaskSummary() { return this.#request("/scheduled-tasks/summary", ScheduledTaskSummarySchema); }
  scheduledTaskUpcoming() { return this.#request("/scheduled-tasks/upcoming", ScheduledTaskUpcomingSchema); }
  scheduledTaskRuns({ page, unreadOnly }: ScheduledTaskRunQuery) {
    const params = new URLSearchParams({ page: String(page) });
    if (unreadOnly !== undefined) params.set("unreadOnly", String(unreadOnly));
    return this.#request(`/scheduled-tasks/runs?${params}`, ScheduledTaskRunPageSchema);
  }
  scheduledTaskRun(id: string) {
    return this.#request(`/scheduled-tasks/runs/${encodeURIComponent(id)}`, ScheduledTaskRunSchema);
  }
  scheduledTaskPlans({ page, status, executorKind, scheduleKind }: ScheduledTaskPlanQuery) {
    const params = new URLSearchParams({ page: String(page) });
    if (status) params.set("status", status);
    if (executorKind) params.set("executorKind", executorKind);
    if (scheduleKind) params.set("scheduleKind", scheduleKind);
    return this.#request(`/scheduled-tasks/plans?${params}`, ScheduledTaskPlanPageSchema);
  }
  saveScheduledTaskPlan(input: ScheduledTaskPlanInput, id?: string) {
    return this.#request(id ? `/scheduled-tasks/plans/${encodeURIComponent(id)}` : "/scheduled-tasks/plans", ScheduledTaskPlanSchema, id ? "PUT" : "POST", input);
  }
  enableScheduledTaskPlan(id: string, enabled: boolean) {
    return this.#request(`/scheduled-tasks/plans/${encodeURIComponent(id)}/status`, ScheduledTaskPlanSchema, "PUT", { enabled });
  }
  acknowledgeScheduledTaskFailures(ids: string[]) {
    return this.#request("/scheduled-tasks/runs/ack", ScheduledTaskSummarySchema, "POST", { ids });
  }
  retryScheduledTaskRun(id: string, requestId: string) {
    const path = `/scheduled-tasks/runs/${encodeURIComponent(id)}/retry`;
    return this.#request(path, ScheduledTaskRunSchema, "POST", { requestId });
  }
  uploadImage(bytes: ArrayBuffer) {
    return this.#request("/images", ImageInfoSchema, "POST", bytes);
  }

  readImage(id: string) {
    return this.#fetch(`/images/${ImageIdSchema.parse(id)}`, async response => {
      const size = Number(response.headers.get("content-length"));
      if (response.headers.get("content-type") !== "image/webp" || !Number.isSafeInteger(size) || size < 1 || size > 32 * 1024 * 1024) {
        await response.body?.cancel();
        throw new ClientError("后端图片格式或大小异常。", "protocol");
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== size) throw new ClientError("图片不完整。", "protocol");
      return bytes;
    });
  }

  submit(id: string, input: SubmitMessage) {
    return this.#submit(`/conversations/${encodeURIComponent(id)}/messages`, RunSubmissionSchema, input);
  }
  persistentChat() { return this.#request("/persistent-chat", PersistentChatDetailSchema); }
  submitPersistentChat(input: SubmitMessage) {
    return this.#submit("/persistent-chat/messages", PersistentChatSubmissionSchema, input);
  }
  #submit<T>(path: string, schema: z.ZodType<T>, input: SubmitMessage) {
    const parsed = SubmitMessageSchema.safeParse(input);
    if (!parsed.success) throw new ClientError("请先输入消息。");
    return this.#request(path, schema, "POST", parsed.data);
  }
  async cancel(target: RunReference) {
    const { path, schema } = runResource(target);
    const run = await this.#request<ExecutionSnapshot>(`${path}/cancel`, schema, "POST", {});
    if (run.id !== target.id) throw new ClientError("后端任务数据不兼容。", "protocol");
    return run;
  }

  async follow(target: RunReference, signal: AbortSignal, update: (run: ExecutionSnapshot) => void): Promise<void> {
    const { path, schema } = runResource(target);
    let after: number | undefined;
    try {
      while (!signal.aborted) {
        const query = after === undefined ? "" : `?after=${after}`;
        const run = await this.#request<ExecutionSnapshot>(`${path}${query}`, schema, "GET", undefined, true, signal);
        if (signal.aborted) return;
        if (run.id !== target.id) throw new ClientError("后端任务数据不兼容。", "protocol");
        if (after === undefined || run.updatedAt > after) {
          update(run);
          after = run.updatedAt;
        }
        if (!isRunActive(run.status)) return;
      }
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
  }
}
