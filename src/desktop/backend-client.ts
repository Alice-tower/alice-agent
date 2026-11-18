import { z } from "zod";
import {
  CLIENT_HEARTBEAT_INTERVAL_MS, DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS, CLIENT_SESSION_HEADER, ClientSessionResultSchema, DeveloperSettingsSchema,
  ConversationDetailSchema, ConversationSchema, ConversationsSchema, ErrorResponseSchema,
  ModelsSchema, ModelSettingsSchema, ModelPolicyInputSchema, ModelPolicySchema, ModelUsageInputSchema, ProviderInputSchema, ProviderDetailsSchema, ProviderListSchema, RunSchema, ServerInfoSchema, SubmitMessageSchema,
} from "../api/contracts.ts";
import type { ClientSessionResult, DeveloperSettings, ModelPolicyInput, ModelUsage, ModelUsageInput, ProviderInput, RunSnapshot, SubmitMessage } from "../api/contracts.ts";
import type { ConnectionInput } from "./bridge.ts";

const connectionSchema = z.strictObject({
  baseUrl: z.url(), token: z.string().min(1).max(8192).refine(value => !/[\r\n]/.test(value)),
});
export class ClientError extends Error {
  readonly kind: "connection" | "authentication" | "protocol" | "request" | "session";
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
      const response = await fetch(`${this.#connection.baseUrl}/api/v1/client-session/attempts/${this.#attemptId}`, {
        method: "DELETE", headers: { Authorization: `Bearer ${this.#connection.token}`, ...(credential ? { [CLIENT_SESSION_HEADER]: credential } : {}) },
        signal: AbortSignal.timeout(2_000), redirect: "error",
      });
      await response.body?.cancel();
    } catch (error) {
      // Release is best effort when the network is unavailable; the lease expires.
      if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
    }
  }

  async #request<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown, sessionRequired = true): Promise<T> {
    this.#assertLive();
    if (sessionRequired && !this.#credential) throw new ClientError("请先连接后端。", "session");
    try {
      const response = await fetch(`${this.#connection.baseUrl}/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.#connection.token}`, ...(this.#credential ? { [CLIENT_SESSION_HEADER]: this.#credential } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(sessionRequired ? 15_000 : 5_000), ...(path.endsWith("/heartbeat") ? [AbortSignal.timeout(5_000)] : [])]), redirect: "error",
      });
      if (!response.ok) await this.#rejectResponse(response);
      const parsed = schema.safeParse(await response.json());
      this.#assertLive();
      if (!parsed.success) throw new ClientError("后端返回了不兼容的数据，请检查客户端与后端版本。", "protocol");
      return parsed.data;
    } catch (error) {
      if (error instanceof ClientError) {
        if (sessionRequired && (error.kind === "session" || error.kind === "authentication")) this.#invalidate(error.message);
        throw error;
      }
      this.#assertLive();
      throw new ClientError("无法连接后端，请检查地址、后端运行状态和网络。", "connection");
    }
  }

  async #rejectResponse(response: Response): Promise<never> {
    if (response.status === 410) {
      await response.body?.cancel();
      throw new ClientError("客户端连接已失效，可能已被其他客户端接管，请重新连接。", "session");
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new ClientError("访问令牌无效，请重新连接。", "authentication");
    }
    const payload = ErrorResponseSchema.safeParse(await response.json().catch(() => null));
    const code = payload.success ? payload.data.error.code : "";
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
    if (response.status === 404) throw new ClientError("内容已不存在，请刷新会话列表。");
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
  testProvider(input: ProviderInput, id?: string) {
    return this.#request(id ? `/providers/${encodeURIComponent(id)}/test` : "/providers/test", ModelsSchema, "POST", ProviderInputSchema.parse(input));
  }
  models(providerId: string) { return this.#request(`/providers/${encodeURIComponent(providerId)}/models`, ModelsSchema); }
  conversations() { return this.#request("/conversations", ConversationsSchema); }
  createConversation() { return this.#request("/conversations", ConversationSchema, "POST", {}); }
  conversation(id: string) { return this.#request(`/conversations/${encodeURIComponent(id)}`, ConversationDetailSchema); }
  submit(id: string, input: SubmitMessage) {
    const parsed = SubmitMessageSchema.safeParse(input);
    if (!parsed.success) throw new ClientError("请先输入消息。");
    return this.#request(`/conversations/${encodeURIComponent(id)}/messages`, RunSchema, "POST", parsed.data);
  }
  cancel(id: string) { return this.#request(`/runs/${encodeURIComponent(id)}/cancel`, RunSchema, "POST", {}); }

  async follow(id: string, signal: AbortSignal, update: (run: RunSnapshot) => void): Promise<void> {
    this.#assertLive();
    if (!this.#credential) throw new ClientError("请先连接后端。", "session");
    const connectionTimeout = new AbortController();
    const timer = setTimeout(() => connectionTimeout.abort(), 15_000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let terminal = false;
    try {
      const response = await fetch(`${this.#connection.baseUrl}/api/v1/runs/${encodeURIComponent(id)}/events`, {
        headers: { Authorization: `Bearer ${this.#connection.token}`, [CLIENT_SESSION_HEADER]: this.#credential, Accept: "text/event-stream" },
        signal: AbortSignal.any([signal, connectionTimeout.signal, this.#lifetime.signal]), redirect: "error",
      });
      clearTimeout(timer);
      if (!response.ok) await this.#rejectResponse(response);
      if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
        throw new ClientError("后端事件流格式不兼容。", "protocol");
      }
      reader = response.body.getReader();
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => connectionTimeout.abort(), 45_000);
      };
      resetIdle();
      const decoder = new TextDecoder();
      let pending = "";
      while (!signal.aborted) {
        const next = await reader.read();
        resetIdle();
        pending = (pending + decoder.decode(next.value, { stream: !next.done })).replace(/\r\n/g, "\n");
        if (pending.length > 4_000_000) throw new ClientError("后端事件过大，已暂停连接。", "protocol");
        let boundary: number;
        while ((boundary = pending.indexOf("\n\n")) !== -1) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          this.#assertLive();
          if (frame.split("\n").some(line => line === "event: session-invalid")) {
            throw new ClientError("连接已被释放或其他客户端接管，请重新连接。", "session");
          }
          if (!frame.split("\n").some(line => line === "event: run" || line === "event:run")) continue;
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          let raw: unknown;
          try { raw = JSON.parse(data); } catch { throw new ClientError("后端事件格式无效。", "protocol"); }
          const parsed = RunSchema.safeParse(raw);
          if (!parsed.success || parsed.data.id !== id) throw new ClientError("后端任务数据不兼容。", "protocol");
          update(parsed.data);
          if (parsed.data.status !== "running") { terminal = true; return; }
        }
        if (next.done) break;
      }
      if (!signal.aborted && !terminal) throw new ClientError("连接已中断，正在恢复任务状态。", "connection");
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ClientError) {
        if (error.kind === "session" || error.kind === "authentication") this.#invalidate(error.message);
        throw error;
      }
      this.#assertLive();
      throw new ClientError("连接已中断，正在恢复任务状态。", "connection");
    } finally {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      await reader?.cancel().catch(() => undefined);
    }
  }
}
