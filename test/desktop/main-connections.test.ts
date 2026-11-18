import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { build } from "esbuild";
import { ConnectionSettings, type SettingsCipher } from "../../src/desktop/settings.ts";

const cipher: SettingsCipher = { encrypt: async value => Buffer.from(value), decrypt: async value => value.toString() };
const backendA = { baseUrl: "http://127.0.0.1:4001", token: "test-token-A" };
const backendB = { baseUrl: "http://127.0.0.1:4002", token: "test-token-B" };
const backendC = { baseUrl: "http://127.0.0.1:4003", token: "test-token-C" };

// Run the real main-process orchestration with controlled encryption and network
// responses. Electron windows and the OS credential service are outside this test.
async function fixture(t: TestContext) {
  const directory = resolve("tmp/main-connection-tests", randomUUID()); await mkdir(directory, { recursive: true });
  const app = new EventEmitter();
  Object.assign(app, { setName() {}, setPath() {}, getPath: () => directory, whenReady: async () => {}, quit() {} });
  type Handler = (event: { sender: unknown; senderFrame: { url: string } }, ...args: unknown[]) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const events: { channel: string; value: unknown }[] = [];
  const ready = Promise.withResolvers<TestWindow>();
  class TestWindow extends EventEmitter {
    readonly webContents = Object.assign(new EventEmitter(), {
      send: (channel: string, value: unknown) => { events.push({ channel, value }); },
      setWindowOpenHandler() {}, session: { setPermissionRequestHandler() {} },
    });
    constructor() { super(); ready.resolve(this); }
    async loadFile() {}
  }
  let paused: { started: ReturnType<typeof Promise.withResolvers<void>>; gate: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  const gates: (() => void)[] = [];
  const invalidPorts = new Set<string>();
  let now = 0;
  const electron = {
    app, BrowserWindow: TestWindow,
    ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (value: string) => {
        const current = paused; paused = undefined;
        if (current) { current.started.resolve(); await current.gate.promise; }
        return cipher.encrypt(value);
      },
      decryptStringAsync: cipher.decrypt,
    },
    session: { fromPartition: () => ({}) },
  };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (init?.method === "DELETE") return Response.json({});
    if (parsed.pathname === "/api/v1/client-session") return Response.json({ status: "connected", credential: "a".repeat(64), timeoutSeconds: 30 });
    if (parsed.pathname === "/api/v1/info") return invalidPorts.has(parsed.port)
      ? Response.json({ error: { code: "client-session-invalid", message: "Invalid session" } }, { status: 410 })
      : Response.json({ version: 1, chatPolicy: null, tools: [] });
    throw new Error(`Unexpected test request: ${parsed.pathname}`);
  };
  const bundle = await build({ entryPoints: ["src/desktop/main.ts"], bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"], write: false });
  assert.ok(bundle.outputFiles[0]);
  const require = createRequire(import.meta.url);
  vm.runInNewContext(bundle.outputFiles[0].text, {
    require: (name: string) => name === "electron" ? electron : require(name),
    __dirname: directory, module: { exports: {} }, exports: {}, process, console, Buffer, crypto,
    performance: { now: () => now }, fetch, URL, TextDecoder, TextEncoder,
    AbortController, AbortSignal, DOMException, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const window = await ready.promise;
  t.after(() => { for (const release of gates) release(); window.emit("closed"); });
  const invoke = async (name: string, ...args: unknown[]) => {
    const action = handlers.get(`desktop:${name}`); assert.ok(action);
    return structuredClone(await action({ sender: window.webContents, senderFrame: { url: pathToFileURL(resolve(directory, "index.html")).href } }, ...args));
  };
  const pauseEncryption = () => {
    const started = Promise.withResolvers<void>(); const gate = Promise.withResolvers<void>();
    paused = { started, gate }; gates.push(gate.resolve);
    return { started: started.promise, release: gate.resolve };
  };
  const settings = new ConnectionSettings(directory, cipher);
  return { directory, invoke, pauseEncryption, settings, events, invalidPorts, advanceTime: (value: number) => { now += value; } };
}

test("invalidation during connection preparation preserves the last saved backend and removes temporary settings", async t => {
  const api = await fixture(t);
  assert.deepEqual(await api.invoke("connect", backendA), { ok: true, value: { status: "connected", info: { version: 1, chatPolicy: null, tools: [] } } });
  const pause = api.pauseEncryption(); const switching = api.invoke("connect", backendB); await pause.started;
  api.invalidPorts.add("4001"); await api.invoke("info");
  pause.release();
  assert.deepEqual(await switching, { ok: false, error: "连接尝试已结束，请重新连接。" });
  assert.deepEqual(await api.settings.read(), backendA);
  assert.deepEqual(await api.invoke("settings"), { ok: true, value: { baseUrl: backendA.baseUrl, configured: true } });
  assert.ok(api.events.some(event => event.channel === "desktop:connection" && typeof event.value === "object" && event.value !== null && "state" in event.value && event.value.state === "disconnected"));
  assert.deepEqual(await readdir(api.directory), ["connection.json"]);
});

test("a cancelled slow save cannot overwrite a newer successfully connected backend", async t => {
  const api = await fixture(t); await api.invoke("connect", backendA);
  const pause = api.pauseEncryption(); const obsolete = api.invoke("connect", backendB); await pause.started;
  await api.invoke("cancelConnect");
  const connected = await api.invoke("connect", backendC);
  assert.deepEqual(connected, { ok: true, value: { status: "connected", info: { version: 1, chatPolicy: null, tools: [] } } });
  pause.release();
  assert.deepEqual(await obsolete, { ok: false, error: "连接尝试已结束，请重新连接。" });
  assert.deepEqual(await api.settings.read(), backendC);
  assert.deepEqual(await api.invoke("settings"), { ok: true, value: { baseUrl: backendC.baseUrl, configured: true } });
  assert.deepEqual(await api.invoke("info"), { ok: true, value: { version: 1, chatPolicy: null, tools: [] } });
  assert.deepEqual(await readdir(api.directory), ["connection.json"]);
});

test("a candidate that expires while settings are prepared cannot commit its connection", async t => {
  const api = await fixture(t); await api.invoke("connect", backendA);
  const pause = api.pauseEncryption(); const expired = api.invoke("connect", backendB); await pause.started;
  api.advanceTime(30_000); pause.release();
  const result = await expired;
  assert.ok(typeof result === "object" && result !== null && "ok" in result && result.ok === false);
  assert.deepEqual(await api.settings.read(), backendA);
  assert.deepEqual(await readdir(api.directory), ["connection.json"]);
});
