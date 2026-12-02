import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { BackendClient, ClientError, validateConnection } from "../../src/desktop/backend-client.ts";
import { RunReferenceSchema } from "../../src/desktop/bridge.ts";
import { API_VERSION, RunIdSchema } from "../../src/api/contracts.ts";
import type { ExecutionSnapshot, RunSnapshot } from "../../src/api/contracts.ts";

async function connectedClient(t: TestContext) {
  const mocked = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ status: "connected", credential: "a".repeat(64), timeoutSeconds: 30 });
  const client = new BackendClient(connection);
  await client.connect();
  globalThis.fetch = mocked;
  t.after(async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () => Response.json({});
    await client.close();
    globalThis.fetch = previous;
  });
  return client;
}

const connection = { baseUrl: "http://127.0.0.1:4317", token: "private-token" };
const apiPath = `/api/v${API_VERSION}`;
const run: RunSnapshot = {
  id: "1", conversationId: "00000000-0000-4000-8000-000000000002",
  requestId: "00000000-0000-4000-8000-000000000003", providerId: "ollama", model: "model",
  status: "completed", turns: 1, content: [{ type: "text", turn: 1, index: 0, text: "你好" }], createdAt: 1, updatedAt: 2,
};

test("accepts local HTTP and remote HTTPS while rejecting ambiguous or insecure connection URLs", () => {
  assert.equal(validateConnection(connection).baseUrl, connection.baseUrl);
  assert.equal(validateConnection({ ...connection, baseUrl: "https://example.test/" }).baseUrl, "https://example.test");
  for (const baseUrl of ["http://192.168.1.10:4317", "file:///tmp/backend", "https://user:secret@example.test", "https://example.test/path", "https://example.test/?token=secret", "https://example.test/#fragment"]) {
    assert.throws(() => validateConnection({ ...connection, baseUrl }), ClientError);
  }
  assert.equal(validateConnection({ ...connection, baseUrl: "http://192.168.1.10:4317" }, true).baseUrl, "http://192.168.1.10:4317");
  assert.throws(() => validateConnection({ ...connection, token: "bad\ntoken" }), ClientError);
});

test("authenticates requests and validates the backend protocol before exposing data", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let requested = "";
  globalThis.fetch = async (url, init) => {
    requested = String(url);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer private-token");
    assert.equal(init?.redirect, "error");
    return Response.json({ version: API_VERSION, chatPolicy: { id: "00000000-0000-4000-8000-000000000004", name: "Custom policy" }, persistentChatPolicy: null, tools: [] });
  };
  const client = await connectedClient(t);
  assert.equal((await client.info()).chatPolicy?.name, "Custom policy");
  assert.equal(requested, `${connection.baseUrl}${apiPath}/info`);
  assert.doesNotMatch(JSON.stringify(client), /private-token/);
  globalThis.fetch = async () => Response.json({ version: 99, chatPolicy: null, persistentChatPolicy: null, tools: [] });
  await assert.rejects(() => client.info(), error => error instanceof ClientError && error.kind === "protocol");
});

test("a version mismatch fails the first connection attempt with an update message", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const [status, code] of [[410, "version-mismatch"], [404, "not-found"]] as const) {
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), `${connection.baseUrl}${apiPath}/client-session`);
      assert.equal(init?.method, "POST");
      requests++;
      return Response.json({ error: { code, message: "private backend message" } }, { status });
    };
    const client = new BackendClient(connection);
    await assert.rejects(client.connect(), error => {
      assert.ok(error instanceof ClientError);
      assert.equal(error.kind, "version");
      assert.match(error.message, /版本/);
      assert.doesNotMatch(error.message, /private backend message/);
      return true;
    });
    assert.equal(client.connected, false);
    assert.equal(requests, 1);
  }
});

test("does not forward provider error bodies or credentials to the renderer", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ error: { code: "unauthorized", message: "private-token secret input" } }, { status: 401 });
  const client = await connectedClient(t);
  await assert.rejects(() => client.info(), error => {
    assert.ok(error instanceof ClientError);
    assert.equal(error.kind, "authentication");
    assert.doesNotMatch(error.message, /private-token|secret input/);
    return true;
  });
  globalThis.fetch = async () => Response.json({ error: { code: "authentication", message: "private-token secret input" } }, { status: 502 });
  const next = await connectedClient(t);
  await assert.rejects(() => next.info(), error => error instanceof ClientError && error.message === "供应商拒绝了访问，请检查 API 密钥。");
});

test("accepts canonical positive decimal run IDs in both desktop scopes", () => {
  for (const scope of ["conversation", "persistent-chat"]) {
    assert.equal(RunReferenceSchema.parse({ scope, id: "1" }).id, "1");
    for (const id of [1, "0", "01", "-1", "1\n", "1e2", "9007199254740992", run.conversationId]) {
      assert.ok(!RunReferenceSchema.safeParse({ scope, id }).success);
    }
  }
  assert.equal(RunIdSchema.parse("9007199254740991"), "9007199254740991");
});

test("follows discrete JSON revisions, skips unchanged waits and keeps watching while cancelling", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const urls: string[] = [];
  const snapshots: ExecutionSnapshot[] = [];
  const running: RunSnapshot = { ...run, status: "running", content: [], updatedAt: 1 };
  const cancelling: RunSnapshot = { ...running, status: "cancelling", updatedAt: 2 };
  const cancelled: RunSnapshot = { ...cancelling, status: "cancelled", updatedAt: 3 };
  const revisions = [running, running, cancelling, cancelled];
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    assert.equal(new Headers(init?.headers).get("x-alice-session"), "a".repeat(64));
    return Response.json(revisions[urls.length - 1]);
  };
  await (await connectedClient(t)).follow({ scope: "conversation", id: run.id }, new AbortController().signal, snapshot => snapshots.push(snapshot));
  assert.deepEqual(snapshots, [running, cancelling, cancelled]);
  assert.deepEqual(urls.map(url => new URL(url).search), ["", "?after=1", "?after=1", "?after=2"]);
});

test("same numeric IDs address different tasks in the two desktop scopes", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const paths: string[] = [];
  const { conversationId: _, ...persistent } = run;
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    paths.push(`${init?.method} ${path}`);
    return Response.json(path.includes("/persistent-chat/") ? { ...persistent, model: "main" } : run);
  };
  const client = await connectedClient(t);
  const conversationRun = { scope: "conversation", id: run.id } as const;
  const persistentRun = { scope: "persistent-chat", id: run.id } as const;
  await client.follow(conversationRun, new AbortController().signal, reply => assert.equal(reply.model, "model"));
  await client.follow(persistentRun, new AbortController().signal, reply => assert.equal(reply.model, "main"));
  assert.equal((await client.cancel(conversationRun)).model, "model");
  assert.equal((await client.cancel(persistentRun)).model, "main");
  assert.deepEqual(paths, [
    `GET ${apiPath}/runs/1`, `GET ${apiPath}/persistent-chat/runs/1`,
    `POST ${apiPath}/runs/1/cancel`, `POST ${apiPath}/persistent-chat/runs/1/cancel`,
  ]);
});

test("rejects an unrelated task snapshot rather than mixing conversations", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => Response.json({ ...run, id: "2" });
  const client = await connectedClient(t);
  await assert.rejects(() => client.follow({ scope: "conversation", id: run.id }, new AbortController().signal, () => assert.fail("No invalid snapshot should be delivered")), error => error instanceof ClientError && error.kind === "protocol");
  await assert.rejects(() => client.cancel({ scope: "conversation", id: run.id }), error => error instanceof ClientError && error.kind === "protocol");
});

test("failed task queries are reconnectable and stopping a watcher aborts its pending request", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const client = await connectedClient(t);
  globalThis.fetch = async () => { throw new TypeError("network lost"); };
  await assert.rejects(() => client.follow({ scope: "conversation", id: run.id }, new AbortController().signal, () => undefined), error => error instanceof ClientError && error.kind === "connection");
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const started = Promise.withResolvers<void>();
  globalThis.fetch = async (_url, init) => {
    requestSignal = init?.signal;
    started.resolve();
    return new Promise((_resolve, reject) => requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true }));
  };
  const pending = client.follow({ scope: "conversation", id: run.id }, controller.signal, () => assert.fail("Stopped watcher must not deliver snapshots"));
  await started.promise;
  controller.abort();
  await pending;
  assert.equal(requestSignal?.aborted, true);
});

test("lost connection responses retry the same attempt, and every business request carries the session credential", async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const attempts: string[] = []; let businessCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) {
      const input: unknown = JSON.parse(String(init?.body));
      assert.ok(input && typeof input === "object" && "attemptId" in input && typeof input.attemptId === "string");
      attempts.push(input.attemptId);
      if (attempts.length === 1) throw new TypeError("Lost response");
      return Response.json({ status: "connected", credential: "b".repeat(64), timeoutSeconds: 30 });
    }
    if (init?.method === "DELETE") return Response.json({});
    assert.equal(new Headers(init?.headers).get("x-alice-session"), "b".repeat(64)); businessCalls++;
    return Response.json({ version: API_VERSION, chatPolicy: null, persistentChatPolicy: null, tools: [] });
  };
  const client = new BackendClient(connection); t.after(() => client.close());
  assert.equal((await client.connect()).status, "connected"); await client.info();
  assert.equal(attempts.length, 2); assert.equal(attempts[0], attempts[1]); assert.equal(businessCalls, 1);
  assert.doesNotMatch(JSON.stringify(client), /bbbbbbbb|private-token/);
});

test("heartbeats run every 10s and successful confirmations renew the local 30s deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let now = 0; let heartbeats = 0; let disconnected = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "c".repeat(64), timeoutSeconds: 30 });
    if (init?.method === "DELETE") return Response.json({});
    assert.ok(String(url).endsWith("/heartbeat")); heartbeats++;
    return Response.json({});
  };
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: () => { disconnected++; } });
  t.after(() => client.close()); await client.connect();
  for (let index = 1; index <= 4; index++) {
    now = index * 10_000; t.mock.timers.tick(10_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(heartbeats, index); assert.equal(client.connected, true);
  }
  assert.equal(disconnected, 0);
});

test("an incompatible heartbeat disconnects immediately and stops further heartbeats", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let now = 0;
  let heartbeats = 0;
  const disconnected: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "c".repeat(64), timeoutSeconds: 30 });
    assert.ok(String(url).endsWith("/heartbeat"));
    assert.deepEqual(JSON.parse(String(init?.body)), {});
    heartbeats++;
    return Response.json({ error: { code: "version-mismatch", message: "API version changed" } }, { status: 410 });
  };
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: message => disconnected.push(message) });
  await client.connect();
  now = 10_000;
  t.mock.timers.tick(10_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(disconnected.length, 1);
  assert.match(disconnected[0]!, /前后端协议版本不一致/);
  await assert.rejects(client.info(), error => error instanceof ClientError && error.kind === "session");
  now = 20_000;
  t.mock.timers.tick(10_000);
  assert.equal(heartbeats, 1);
  assert.equal(disconnected.length, 1);
});

test("pending heartbeats do not overlap, and a response arriving after 30s cannot revive a cleared connection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let now = 0; let heartbeats = 0; const disconnected: string[] = [];
  const gate = Promise.withResolvers<Response>();
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "d".repeat(64), timeoutSeconds: 30 });
    heartbeats++; return gate.promise;
  };
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: message => disconnected.push(message) });
  await client.connect();
  now = 10_000; t.mock.timers.tick(10_000); assert.equal(heartbeats, 1);
  now = 20_000; t.mock.timers.tick(10_000); assert.equal(heartbeats, 1);
  now = 30_000; t.mock.timers.tick(10_000); assert.equal(disconnected.length, 1);
  gate.resolve(Response.json({})); await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects(() => client.info(), error => error instanceof ClientError && error.kind === "session");
  now = 60_000; t.mock.timers.tick(30_000);
  assert.equal(heartbeats, 1); assert.equal(disconnected.length, 1);
});

test("session invalidation aborts old requests and emits a single disconnect even when several responses report expiry", async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let disconnected = 0; let signal: AbortSignal | null | undefined;
  const gate = Promise.withResolvers<Response>();
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "e".repeat(64), timeoutSeconds: 30 });
    signal = init?.signal; return gate.promise;
  };
  const client = new BackendClient(connection, false, { onDisconnect: () => { disconnected++; } });
  await client.connect();
  const requests = [client.info(), client.info()];
  const checked = Promise.all(requests.map(request => assert.rejects(() => request, error => error instanceof ClientError && error.kind === "session")));
  gate.resolve(Response.json({ error: { code: "client-session-invalid", message: "private detail" } }, { status: 410 }));
  await checked;
  assert.equal(disconnected, 1); assert.ok(signal?.aborted);
});

test("the connection uses the backend's advertised timeout instead of a fixed 30s deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let now = 0; const disconnected: string[] = [];
  const gate = Promise.withResolvers<Response>();
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "f".repeat(64), timeoutSeconds: 60 });
    if (init?.method === "DELETE") return Response.json({});
    return gate.promise;
  };
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: message => disconnected.push(message) });
  t.after(() => client.close()); await client.connect();
  now = 30_000; t.mock.timers.tick(30_000);
  assert.equal(client.connected, true); assert.equal(disconnected.length, 0);
  now = 60_000; t.mock.timers.tick(30_000);
  assert.equal(disconnected.length, 1); assert.match(disconnected[0]!, /60 秒/);
  gate.resolve(Response.json({})); await new Promise<void>(resolve => setImmediate(resolve));
});

test("successful reads and saves update the remembered timeout without renewing heartbeat, while failed saves retain it", async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let now = 0; let serverTimeout = 30; let failSave = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "a".repeat(64), timeoutSeconds: 30 });
    if (init?.method === "DELETE") return Response.json({});
    if (init?.method === "PUT") {
      if (failSave) return Response.json({ error: { code: "unavailable", message: "Unavailable" } }, { status: 503 });
      serverTimeout = 60;
    }
    return Response.json({ clientSessionTimeoutSeconds: serverTimeout });
  };
  const disconnected: string[] = [];
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: message => disconnected.push(message) });
  t.after(() => client.close()); await client.connect();
  now = 1_000; await client.saveDeveloperSettings({ clientSessionTimeoutSeconds: 60 });
  now = 30_000; assert.equal(client.connected, true);
  serverTimeout = 45; now = 31_000; await client.developerSettings();
  failSave = true; now = 32_000;
  await assert.rejects(() => client.saveDeveloperSettings({ clientSessionTimeoutSeconds: 90 }), /503/);
  now = 44_999; assert.equal(client.connected, true);
  now = 45_000; await assert.rejects(() => client.info(), error => error instanceof ClientError && error.kind === "session");
  assert.equal(disconnected.length, 1); assert.match(disconnected[0]!, /45 秒/);
});

test("a late settings response cannot revive a connection whose remembered timeout has already expired", async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let now = 0; let disconnected = 0;
  const gate = Promise.withResolvers<Response>();
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/client-session")) return Response.json({ status: "connected", credential: "a".repeat(64), timeoutSeconds: 20 });
    if (init?.method === "DELETE") return Response.json({});
    return gate.promise;
  };
  const client = new BackendClient(connection, false, { now: () => now, onDisconnect: () => { disconnected++; } });
  t.after(() => client.close()); await client.connect();
  now = 19_000; const pending = client.developerSettings();
  const checked = assert.rejects(() => pending, error => error instanceof ClientError && error.kind === "session");
  now = 20_000; gate.resolve(Response.json({ clientSessionTimeoutSeconds: 60 }));
  await checked; assert.equal(disconnected, 1);
});
