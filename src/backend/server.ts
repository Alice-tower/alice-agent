import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ApplicationError } from "../api/application-error.ts";
import { base64Size, IMAGE_REQUEST_SIZE_ERROR, MAX_IMAGE_REQUEST_BYTES } from "../api/contracts.ts";
import { SystemPromptInputSchema, ContextCatalogEditSchema, ContextCatalogKindSchema, ContextCatalogOrderSchema, ContextItemIdSchema, ContextPreviewInputSchema, ContextSelectionSchema, ContextUsageSchema, ConversationSchema, RunIdSchema } from "../api/contracts.ts";
import { API_VERSION, API_VERSION_MISMATCH, CLIENT_SESSION_HEADER, ClientSessionInputSchema, CompressionSettingsSchema, DeveloperSettingsSchema, ImageIdSchema, MAX_IMAGE_BYTES, MAX_MESSAGE_TEXT_BYTES, ProviderInputSchema, ProviderTestInputSchema, ModelPolicyInputSchema, ModelUsageSchema, ModelUsageInputSchema, SubmitMessageSchema } from "../api/contracts.ts";
import { ContextConfigurationError, type ContextService } from "../context/index.ts";
import { ClientSessions, ClientSessionError } from "./client-sessions.ts";
import { ProviderError, ModelConfigurationError, type ModelConfiguration } from "../provider/index.ts";
import type { PersistentChatService } from "../persistent-chat/index.ts";
import type { RunService } from "../runs/index.ts";
import type { ScheduledTaskService } from "../scheduled-tasks/index.ts";
import type { CompressionSettingsStore, FileImageStore } from "../storage/index.ts";
import { scheduledTaskRoute } from "./scheduled-task-routes.ts";
import { previewContext } from "./context-preview.ts";

function authenticate(request: IncomingMessage, token: string): boolean {
  const value = request.headers.authorization;
  const expected = Buffer.from(`Bearer ${token}`);
  const received = Buffer.from(value ?? "");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

const bodyLimits = {
  standard: 128 * 1024,
  // A JSON escape can take six bytes for one byte of text. Reserve room for the other fields as well.
  message: MAX_MESSAGE_TEXT_BYTES * 8,
};

async function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new ApplicationError(413, "body-too-large", "请求内容过长。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function body(request: IncomingMessage, limit = bodyLimits.standard): Promise<unknown> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new ApplicationError(415, "content-type", "请求必须使用 JSON。");
  const bytes = await readBytes(request, limit);
  try { return JSON.parse(bytes.toString()); }
  catch { throw new ApplicationError(400, "json", "JSON 格式不正确。"); }
}

export function createBackendServer(options: {
  token: string; service: RunService; persistentChat: PersistentChatService; models: ModelConfiguration; context: ContextService; sessions?: ClientSessions;
  scheduledTasks?: ScheduledTaskService;
  compressionSettings?: CompressionSettingsStore;
  images?: Pick<FileImageStore, "read" | "save">;
}) {
  if (options.token.length < 24) throw new Error("Backend token must contain at least 24 characters");
  const { service, persistentChat, models, context } = options;
  const sessions = options.sessions ?? new ClientSessions();
  const server = createServer((request, response) => {
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(JSON.stringify(value));
    };
    void (async () => {
      if (!authenticate(request, options.token)) throw new ApplicationError(401, "authentication", "访问凭据无效。");
      const url = new URL(request.url ?? "/", "http://backend.local");
      const parts = url.pathname.split("/").filter(Boolean).map(part => decodeURIComponent(part));
      if (parts[0] !== "api" || !/^v\d+$/.test(parts[1] ?? "")) throw new ApplicationError(404, "not-found", "接口不存在。");
      if (parts[1] !== `v${API_VERSION}`) {
        throw new ApplicationError(410, API_VERSION_MISMATCH, `后端仅支持 API v${API_VERSION}，请将前后端更新到相同协议版本。`);
      }
      const method = request.method;
      const header = request.headers[CLIENT_SESSION_HEADER];
      const credential = typeof header === "string" ? header : undefined;
      if (parts.length === 3 && parts[2] === "client-session" && method === "POST") {
        return json(200, sessions.acquire(ClientSessionInputSchema.parse(await body(request))));
      }
      if (parts.length === 5 && parts[2] === "client-session" && parts[3] === "attempts" && method === "DELETE") {
        sessions.cancelAttempt(z.uuid().parse(parts[4])); return json(200, {});
      }
      const sessionSignal = sessions.require(credential);
      // Read and validate the entire body before accepting a mutation. A slow old
      // request must not cross a takeover while it is still uploading its body.
      const readBody = async (kind: keyof typeof bodyLimits = "standard") => {
        const value = await body(request, bodyLimits[kind]);
        sessions.require(credential);
        return value;
      };
      if (parts.length === 3 && parts[2] === "client-session" && method === "DELETE") {
        sessions.release(credential); return json(200, {});
      }
      if (parts.length === 4 && parts[2] === "client-session" && parts[3] === "heartbeat" && method === "POST") {
        z.strictObject({}).parse(await readBody()); sessions.heartbeat(credential); return json(200, {});
      }
      const checkActive = () => {
        sessions.require(credential);
        if (response.destroyed) throw new ApplicationError(400, "disconnected", "连接已断开。");
      };
      if (parts[2] === "images" && options.images) {
        if (method === "POST" && parts.length === 3) {
          const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
          if (type !== "application/octet-stream" && !type?.startsWith("image/")) {
            throw new ApplicationError(415, "content-type", "请直接上传图片文件。");
          }
          const bytes = await readBytes(request, MAX_IMAGE_BYTES);
          return json(201, await options.images.save("user", bytes, checkActive));
        }
        if (method === "GET" && parts.length === 4) {
          const { info, bytes } = await options.images.read(ImageIdSchema.parse(parts[3]));
          checkActive();
          response.writeHead(200, { "content-type": info.mimeType, "content-length": bytes.length,
            "cache-control": "no-store", "x-content-type-options": "nosniff" });
          return response.end(bytes);
        }
      }
      if (method === "POST" && ((parts[2] === "conversations" && parts.length === 5 && parts[4] === "messages")
        || (parts[2] === "persistent-chat" && parts.length === 4 && parts[3] === "messages"))) {
        const input = SubmitMessageSchema.parse(await readBody("message"));
        const id = parts[2] === "conversations" ? parts[3] : undefined;
        const loadedImages = [];
        if (input.imageIds) {
          // Retries are checked against the stored input even if the image file has since disappeared.
          const existing = id ? service.findRequest(id, input.requestId) : persistentChat.findRequest(input.requestId);
          if (!existing) {
            if (!options.images) throw new ApplicationError(503, "images-unavailable", "图片存储不可用。");
            let encodedBytes = 0;
            for (const imageId of input.imageIds) {
              const image = await options.images.read(imageId);
              checkActive();
              encodedBytes += base64Size(image.bytes.length);
              if (encodedBytes > MAX_IMAGE_REQUEST_BYTES) throw new ApplicationError(413, "image-request-too-large", IMAGE_REQUEST_SIZE_ERROR);
              loadedImages.push(image);
            }
          }
        }
        checkActive();
        const message = loadedImages.length ? { ...input, loadedImages } : input;
        return json(202, id ? service.submit(id, message) : persistentChat.submit(message));
      }
      if (parts[2] === "scheduled-tasks" && options.scheduledTasks) {
        const result = await scheduledTaskRoute(options.scheduledTasks, parts.slice(3), method, url.searchParams, readBody);
        if (result) return json(result.status, result.body);
      }
      if (parts.length === 3 && parts[2] === "developer-settings") {
        if (method === "GET") return json(200, sessions.developerSettings());
        if (method === "PUT") return json(200, await sessions.saveDeveloperSettings(DeveloperSettingsSchema.parse(await readBody())));
      }
      if (parts.length === 3 && parts[2] === "compression-settings" && options.compressionSettings) {
        if (method === "GET") return json(200, await options.compressionSettings.load());
        if (method === "PUT") {
          const settings = CompressionSettingsSchema.parse(await readBody());
          await options.compressionSettings.save(settings);
          return json(200, settings);
        }
      }
      if (method === "GET" && parts.length === 3 && parts[2] === "info") {
        const chat = models.effectivePolicy("chat");
        const persistentChat = models.effectivePolicy("persistent-chat");
        return json(200, {
          version: API_VERSION,
          chatPolicy: chat ? { id: chat.id, name: chat.name } : null,
          persistentChatPolicy: persistentChat ? { id: persistentChat.id, name: persistentChat.name } : null,
          tools: context.toolNames(),
        });
      }
      if (parts[2] === "context") {
        if (parts.length === 4 && parts[3] === "preview" && method === "POST") {
          const preview = await previewContext(ContextPreviewInputSchema.parse(await readBody("message")), options);
          checkActive();
          return json(200, preview);
        }
        if (parts[3] === "catalog") {
          if (parts.length === 4 && method === "GET") return json(200, context.catalog());
          if (parts.length === 5 && parts[4] === "system-prompts" && method === "POST") {
            return json(201, context.createSystemPrompt(SystemPromptInputSchema.parse(await readBody("message"))));
          }
          if (parts.length === 5 && method === "DELETE") {
            context.deleteSystemPrompt(ContextItemIdSchema.parse(parts[4]));
            return json(200, {});
          }
          if (parts.length === 6 && parts[4] === "groups" && method === "PUT") {
            const kind = ContextCatalogKindSchema.parse(parts[5]);
            const { itemIds } = ContextCatalogOrderSchema.parse(await readBody());
            return json(200, context.reorderCatalog(kind, itemIds));
          }
          if (parts.length === 5 && method === "PUT") {
            return json(200, context.editCatalogItem(ContextItemIdSchema.parse(parts[4]), ContextCatalogEditSchema.parse(await readBody("message"))));
          }
        }
        if (parts[3] === "profiles" && parts.length === 5) {
          const usage = ContextUsageSchema.parse(parts[4]);
          if (method === "GET") return json(200, context.profile(usage));
          if (method === "PUT") return json(200, await context.saveProfile(usage, ContextSelectionSchema.parse(await readBody())));
        }
      }
      if (parts.length === 3 && parts[2] === "model-settings" && method === "GET") return json(200, models.settings());
      if (parts[2] === "providers") {
        if (parts.length === 3 && method === "GET") return json(200, models.list());
        if (parts.length === 3 && method === "POST") return json(201, await models.saveProvider(ProviderInputSchema.parse(await readBody())));
        if (parts.length === 4 && parts[3] === "test" && method === "POST") return json(200, await models.testProvider(ProviderTestInputSchema.parse(await readBody())));
        if (parts[3] && parts.length >= 4) {
          const id = z.uuid().parse(parts[3]);
          if (parts.length === 4 && method === "PUT") return json(200, await models.saveProvider(ProviderInputSchema.parse(await readBody()), id));
          if (parts.length === 4 && method === "DELETE") { await models.removeProvider(id); return json(200, {}); }
          if (parts.length === 5 && parts[4] === "test" && method === "POST") return json(200, await models.testProvider(ProviderTestInputSchema.parse(await readBody()), id));
          if (parts.length === 5 && parts[4] === "models" && method === "GET") {
            const controller = new AbortController();
            const cancel = () => controller.abort(); response.once("close", cancel);
            try { return json(200, await models.models(id, controller.signal)); }
            finally { response.off("close", cancel); }
          }
        }
      }
      if (parts[2] === "model-policies") {
        if (parts.length === 3 && method === "POST") return json(201, await models.savePolicy(ModelPolicyInputSchema.parse(await readBody())));
        if (parts.length === 4) {
          const id = z.uuid().parse(parts[3]);
          if (method === "PUT") return json(200, await models.savePolicy(ModelPolicyInputSchema.parse(await readBody()), id));
          if (method === "DELETE") { await models.removePolicy(id); return json(200, {}); }
        }
      }
      if (parts[2] === "model-usages" && parts.length === 4 && method === "PUT") {
        await models.setUsage(ModelUsageSchema.parse(parts[3]), ModelUsageInputSchema.parse(await readBody()));
        return json(200, {});
      }
      if (parts[2] === "conversations") {
        if (parts.length === 3 && method === "GET") return json(200, service.listConversations());
        if (parts.length === 3 && method === "POST") { z.strictObject({}).parse(await readBody()); return json(201, service.createConversation()); }
        if (parts.length === 4 && method === "GET") return json(200, service.conversation(parts[3]!));
        if (parts[4] === "request-records" && method === "GET") {
          const id = ConversationSchema.shape.id.parse(parts[3]);
          if (parts.length === 5) return json(200, service.requestRecords(id));
          if (parts.length === 6 && parts[5] === "latest-usage") return json(200, service.latestRequestUsage(id));
          if (parts.length === 6) return json(200, service.requestRecord(id, RunIdSchema.parse(parts[5])));
        }
      }
      const isPersistent = parts[2] === "persistent-chat";
      if (isPersistent) {
        if (parts.length === 3 && method === "GET") return json(200, persistentChat.detail());
        if (parts[3] === "request-records" && method === "GET") {
          if (parts.length === 4) return json(200, persistentChat.requestRecords());
          if (parts.length === 5 && parts[4] === "latest-usage") return json(200, persistentChat.latestRequestUsage());
          if (parts.length === 5) return json(200, persistentChat.requestRecord(RunIdSchema.parse(parts[4])));
        }
      }
      const runRoute = parts.slice(isPersistent ? 3 : 2);
      const [resource, id, action] = runRoute;
      if (resource === "runs" && id) {
        const runs = isPersistent ? persistentChat : service;
        if (runRoute.length === 2 && method === "GET") {
          const after = url.searchParams.get("after");
          if (after === null) return json(200, runs.run(id));
          const revision = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).parse(after);
          const disconnected = new AbortController();
          const cancel = () => disconnected.abort();
          response.once("close", cancel);
          try {
            const run = await runs.waitForUpdate(id, revision, AbortSignal.any([sessionSignal, disconnected.signal, AbortSignal.timeout(10_000)]));
            if (response.destroyed) return;
            sessions.require(credential);
            return json(200, run);
          } finally { response.off("close", cancel); }
        }
        if (runRoute.length === 3 && action === "cancel" && method === "POST") { z.strictObject({}).parse(await readBody()); return json(200, runs.cancel(id)); }
      }
      throw new ApplicationError(404, "not-found", "接口不存在。");
    })().catch(error => {
      if (response.headersSent) { response.destroy(); return; }
      if (error instanceof ApplicationError) {
        if (error.code === "body-too-large") response.setHeader("Connection", "close");
        return json(error.status, { error: { code: error.code, message: error.message } });
      }
      if (error instanceof ClientSessionError) return json(error.status, { error: { code: error.code, message: error.message } });
      if (error instanceof ModelConfigurationError) return json(error.status, { error: { code: "model-configuration", message: error.message } });
      if (error instanceof ContextConfigurationError) return json(error.status, { error: { code: "context-configuration", message: error.message } });
      if (error instanceof z.ZodError || error instanceof URIError) return json(400, { error: { code: "invalid-request", message: "请求参数不正确。" } });
      if (error instanceof ProviderError) return json(502, { error: { code: error.code, message: error.message } });
      json(500, { error: { code: "internal", message: "后端暂时无法完成请求。" } });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.once("close", () => sessions.close());
  return server;
}
