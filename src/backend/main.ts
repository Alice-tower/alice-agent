import { mkdir, chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { ContextService } from "../context/index.ts";
import { ProviderRegistry, ModelConfiguration } from "../provider/index.ts";
import { createPiRuntime } from "../runtime/index.ts";
import { registerBackendTimeTool } from "../tools/index.ts";
import { openSqliteStorage, FileImageStore, FileCompressionSettingsStore, FileContextProfileStore, FileModelConfigurationStore, FileDeveloperSettingsStore } from "../storage/index.ts";
import { ClientSessions } from "./client-sessions.ts";
import { RunService } from "../runs/index.ts";
import { PersistentChatService } from "../persistent-chat/index.ts";
import { ScheduledTaskService } from "../scheduled-tasks/index.ts";
import { scheduledChatAdapter } from "./scheduled-chat.ts";
import { backendViewImage } from "./view-image.ts";
import { createBackendServer } from "./server.ts";
import { LocalSecretStore } from "../secrets/index.ts";

const config = z.object({
  host: z.string().min(1), port: z.coerce.number().int().min(0).max(65535),
  dataDir: z.string().min(1),
}).parse({
  host: process.env.ALICE_HOST ?? "127.0.0.1", port: process.env.ALICE_PORT ?? 4317,
  dataDir: process.env.ALICE_DATA_DIR ?? "data",
});
if (!["127.0.0.1", "::1", "localhost"].includes(config.host) && process.env.ALICE_ALLOW_INSECURE_LAN !== "1") {
  throw new Error("LAN HTTP requires ALICE_ALLOW_INSECURE_LAN=1 for trusted-network development, or deploy behind a TLS reverse proxy.");
}
const dataDir = resolve(config.dataDir);
await mkdir(dataDir, { recursive: true, mode: 0o700 });
await chmod(dataDir, 0o700);
const secrets = new LocalSecretStore(process.env.ALICE_SECRETS_DIR ?? "secrets");
await secrets.initialize();
const tokenPath = secrets.path("access-token");
const token = process.env.ALICE_ACCESS_TOKEN ?? await secrets.accessToken();
const providers = new ProviderRegistry();
const storage = openSqliteStorage(resolve(dataDir, "alice.sqlite"));
const images = new FileImageStore(resolve(dataDir, "images"));
const context = new ContextService({
  catalog: storage.contextCatalog, profiles: new FileContextProfileStore(resolve(dataDir, "context-profiles.json")),
  readHistoryImage: id => images.historyBytes(id),
  tools: [registerBackendTimeTool(), backendViewImage(images)],
});
await context.initialize();
const models = new ModelConfiguration(providers, new FileModelConfigurationStore(resolve(dataDir, "model-settings.json")), secrets);
await models.initialize();
const runtime = createPiRuntime();
const service = new RunService({ store: storage.chat, models, runtime, context });
const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, runtime, context });
const scheduledTasks = new ScheduledTaskService({ store: storage.scheduledTasks, chats: scheduledChatAdapter(service, persistentChat) });
const sessions = new ClientSessions(() => performance.now(), new FileDeveloperSettingsStore(resolve(dataDir, "developer-settings.json")));
await sessions.initialize();
const compressionSettings = new FileCompressionSettingsStore(resolve(dataDir, "compression-settings.json"));
const server = createBackendServer({ token, images, service, persistentChat, models, sessions, context, scheduledTasks, compressionSettings });
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  void Promise.all([closed, scheduledTasks.stop(), service.stop(), persistentChat.stop()]).then(() => storage.close());
};
server.on("error", error => { console.error("Backend could not listen:", error.message); process.exitCode = 1; stop(); });
server.listen(config.port, config.host, () => {
  scheduledTasks.start();
  const address = server.address();
  console.log(`Alice backend listening on ${config.host}:${typeof address === "object" && address ? address.port : config.port}`);
  console.log(process.env.ALICE_ACCESS_TOKEN ? "Access token supplied by environment." : `Access token file: ${tokenPath}`);
});
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
