import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ClientSessions, ClientSessionError, type DeveloperSettingsStore } from "../../src/backend/client-sessions.ts";
import { FileCompressionSettingsStore, FileDeveloperSettingsStore, openSqliteStorage } from "../../src/storage/index.ts";
import { createBackendServer } from "../../src/backend/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import type { AgentRuntime } from "../../src/runtime/index.ts";
import { ProviderRegistry } from "../../src/provider/index.ts";
import { BackendClient } from "../../src/desktop/backend-client.ts";
import { API_VERSION, CLIENT_SESSION_HEADER } from "../../src/api/contracts.ts";
import { mockContext } from "./context-fixture.ts";
import { memoryModelConfiguration } from "./model-fixture.ts";

const token = "developer-settings-test-token-0123456789";

async function fixture(t: TestContext, resource = "developer-settings") {
  const directory = resolve("tmp/developer-settings-tests", randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, "developer-settings.json"); let now = 0;
  const sessions = new ClientSessions(() => now, new FileDeveloperSettingsStore(path)); await sessions.initialize();
  const { models } = await memoryModelConfiguration(new ProviderRegistry());
  const storage = openSqliteStorage(":memory:");
  const context = await mockContext(storage.contextCatalog);
  const runtime: AgentRuntime = { async *run() { yield { type: "done", result: { status: "completed", messages: [], turns: 0 } }; } };
  const service = new RunService({ store: storage.chat, models, context, runtime });
  const persistentChat = new PersistentChatService({ store: storage.persistentChat, models, context, runtime });
  const compressionSettings = new FileCompressionSettingsStore(resolve(directory, "compression-settings.json"));
  const server = createBackendServer({ token, sessions, service, persistentChat, models, context, compressionSettings });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new BackendClient({ baseUrl, token }); const connected = await client.connect();
  assert.equal(connected.status, "connected"); if (connected.status !== "connected") throw new Error("Expected connection");
  t.after(async () => { await client.close(); await Promise.all([service.stop(), persistentChat.stop()]); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); storage.close(); });
  const request = (method: string, body?: unknown, credential: string | undefined = connected.credential, key = token) => fetch(`${baseUrl}/api/v${API_VERSION}/${resource}`, {
    method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(credential ? { [CLIENT_SESSION_HEADER]: credential } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { directory, path, sessions, client, request, compressionSettings, credential: connected.credential, setTime: (value: number) => { now = value; } };
}

test("compression thresholds use whole decimal K, persist only on success and remain separate from client settings", async t => {
  const api = await fixture(t, "compression-settings");
  const path = resolve(api.directory, "compression-settings.json");
  assert.deepEqual(await api.client.compressionSettings(), { thresholdTokens: 128000 });
  assert.equal((await api.request("GET", undefined, undefined, "wrong-token")).status, 401);
  assert.equal((await api.request("PUT", { thresholdTokens: 4000 }, "")).status, 410);
  for (const input of [{}, ...[0, 999, 1500, 1025000, "64000"].map(thresholdTokens => ({ thresholdTokens })), { thresholdTokens: 1000, extra: 1 }]) {
    assert.equal((await api.request("PUT", input)).status, 400);
  }
  await assert.rejects(() => readFile(path), { code: "ENOENT" });
  for (const thresholdTokens of [1000, 1024000]) {
    assert.deepEqual(await api.client.saveCompressionSettings({ thresholdTokens }), { thresholdTokens });
    assert.deepEqual(await new FileCompressionSettingsStore(path).load(), { thresholdTokens });
  }
  t.mock.method(api.compressionSettings, "save", async () => { throw new Error("disk full"); }, { times: 1 });
  await assert.rejects(api.client.saveCompressionSettings({ thresholdTokens: 5000 }), /500/);
  assert.deepEqual(await api.client.compressionSettings(), { thresholdTokens: 1024000 });
  assert.deepEqual(await api.client.developerSettings(), { clientSessionTimeoutSeconds: 30 });
  const invalid = '{"thresholdTokens":0}';
  await writeFile(path, invalid);
  await assert.rejects(api.client.compressionSettings(), /500/);
  assert.equal(await readFile(path, "utf8"), invalid);
});

test("developer settings are authenticated, validated, saved on the backend, and restored after restart", async t => {
  const api = await fixture(t);
  assert.deepEqual(await api.client.developerSettings(), { clientSessionTimeoutSeconds: 30 });
  assert.equal((await api.request("GET", undefined, undefined, "wrong-token")).status, 401);
  assert.equal((await api.request("GET", undefined, "")).status, 410);
  assert.equal((await api.request("PUT", { clientSessionTimeoutSeconds: 60 }, "")).status, 410);
  for (const input of [{}, { clientSessionTimeoutSeconds: 19 }, { clientSessionTimeoutSeconds: 301 }, { clientSessionTimeoutSeconds: 20.5 }, { clientSessionTimeoutSeconds: "60" }, { clientSessionTimeoutSeconds: 60, extra: true }]) {
    assert.equal((await api.request("PUT", input)).status, 400);
  }
  assert.deepEqual(await api.client.saveDeveloperSettings({ clientSessionTimeoutSeconds: 60 }), { clientSessionTimeoutSeconds: 60 });
  assert.deepEqual(JSON.parse(await readFile(api.path, "utf8")), { clientSessionTimeoutSeconds: 60 });
  const restarted = new ClientSessions(undefined, new FileDeveloperSettingsStore(api.path)); t.after(() => restarted.close()); await restarted.initialize();
  assert.deepEqual(restarted.developerSettings(), { clientSessionTimeoutSeconds: 60 });
  const nextConnection = restarted.acquire({ attemptId: randomUUID() });
  assert.ok(nextConnection.status === "connected"); assert.equal(nextConnection.timeoutSeconds, 60);
  // The active backend lease immediately uses the new limit. Reading data does not renew it.
  api.setTime(30_000); assert.equal((await api.request("GET")).status, 200);
  api.setTime(60_000); assert.equal((await api.request("GET")).status, 410);
});

test("reducing the timeout expires the current lease from its last heartbeat without resetting its age", async t => {
  const api = await fixture(t);
  const signal = api.sessions.require(api.credential);
  api.setTime(25_000);
  assert.deepEqual(await (await api.request("PUT", { clientSessionTimeoutSeconds: 20 })).json(), { clientSessionTimeoutSeconds: 20 });
  assert.ok(signal.aborted);
  assert.throws(() => api.sessions.require(api.credential), ClientSessionError);
  assert.deepEqual(JSON.parse(await readFile(api.path, "utf8")), { clientSessionTimeoutSeconds: 20 });
});

test("failed persistence leaves both the saved timeout and the active lease unchanged, and a later save can succeed", async t => {
  let now = 0; let fail = true; let stored = { clientSessionTimeoutSeconds: 30 };
  const settingsStore: DeveloperSettingsStore = { load: async () => stored, save: async settings => { if (fail) throw new Error("disk full"); stored = settings; } };
  const sessions = new ClientSessions(() => now, settingsStore); t.after(() => sessions.close()); await sessions.initialize();
  const result = sessions.acquire({ attemptId: randomUUID() }); assert.ok(result.status === "connected");
  now = 25_000;
  await assert.rejects(() => sessions.saveDeveloperSettings({ clientSessionTimeoutSeconds: 20 }), /disk full/);
  assert.deepEqual(sessions.developerSettings(), { clientSessionTimeoutSeconds: 30 }); assert.deepEqual(stored, { clientSessionTimeoutSeconds: 30 });
  assert.equal(sessions.require(result.credential).aborted, false);
  fail = false; await sessions.saveDeveloperSettings({ clientSessionTimeoutSeconds: 60 });
  now = 30_000; assert.equal(sessions.require(result.credential).aborted, false);
  now = 60_000; assert.throws(() => sessions.require(result.credential), ClientSessionError);
});

test("increasing the timeout during a slow save never revives a lease that expired while persistence was pending", async t => {
  let now = 0; const started = Promise.withResolvers<void>(); const gate = Promise.withResolvers<void>();
  const settingsStore: DeveloperSettingsStore = { load: async () => ({ clientSessionTimeoutSeconds: 30 }), save: async () => { started.resolve(); await gate.promise; } };
  const sessions = new ClientSessions(() => now, settingsStore); t.after(() => { gate.resolve(); sessions.close(); }); await sessions.initialize();
  const result = sessions.acquire({ attemptId: randomUUID() }); assert.ok(result.status === "connected");
  const signal = sessions.require(result.credential); const saved = sessions.saveDeveloperSettings({ clientSessionTimeoutSeconds: 60 });
  await started.promise; now = 30_000; gate.resolve(); await saved;
  assert.ok(signal.aborted); assert.throws(() => sessions.heartbeat(result.credential), ClientSessionError);
  assert.deepEqual(sessions.developerSettings(), { clientSessionTimeoutSeconds: 60 });
});

test("invalid persisted developer settings fail startup without replacing the file", async () => {
  const directory = resolve("tmp/developer-settings-tests", randomUUID()); await mkdir(directory, { recursive: true });
  const path = resolve(directory, "developer-settings.json"); const invalid = '{"clientSessionTimeoutSeconds":0}'; await writeFile(path, invalid);
  const sessions = new ClientSessions(undefined, new FileDeveloperSettingsStore(path));
  await assert.rejects(() => sessions.initialize()); assert.equal(await readFile(path, "utf8"), invalid); sessions.close();
});
