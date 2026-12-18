import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { API_VERSION, CLIENT_SESSION_HEADER, ImageInfoSchema, MAX_IMAGE_BYTES, type ImageInfo } from "../../src/api/contracts.ts";
import { ClientSessions } from "../../src/backend/client-sessions.ts";
import { createBackendServer } from "../../src/backend/server.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { ProviderRegistry, type ProviderMessage } from "../../src/provider/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { FileImageStore, openSqliteStorage } from "../../src/storage/index.ts";
import { mockContext } from "./context-fixture.ts";
import { configureChat, memoryModelConfiguration } from "./model-fixture.ts";

const png = (background: string) => sharp({ create: { width: 16, height: 8, channels: 4, background } }).png().toBuffer();

async function directory(t: TestContext) {
  await mkdir("tmp", { recursive: true });
  const path = await mkdtemp(resolve("tmp/images-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function start(path: string, images = new FileImageStore(resolve(path, "images"))) {
  const requests: ProviderMessage[][] = [];
  const registry = new ProviderRegistry([{ protocol: "openai-chat", create: config => ({
    id: config.id, protocol: config.protocol, listModels: async () => [{ id: "test-model", name: "Mock" }],
    complete: async () => { throw new Error("Expected stream"); },
    async *stream(request, options) {
      requests.push(request.messages);
      options?.onHttpRequest?.({ method: "POST", url: "https://fixture.invalid", body: "{}" });
      yield { type: "done", result: {
        providerId: config.id, model: request.model, finishReason: "stop",
        message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
      } };
    },
  }) }]);
  const { models } = await memoryModelConfiguration(registry);
  const { policy } = await configureChat(models);
  await models.setUsage("persistent-chat", { primaryPolicyId: policy.id });
  const storage = openSqliteStorage(resolve(path, "alice.sqlite"));
  const context = await mockContext(storage.contextCatalog, [], id => images.historyBytes(id));
  const shared = { models, context, runtime: createPiRuntime() };
  const service = new RunService({ ...shared, store: storage.chat });
  const persistentChat = new PersistentChatService({ ...shared, store: storage.persistentChat });
  const token = randomUUID();
  const sessions = new ClientSessions();
  const active = sessions.acquire({ attemptId: randomUUID() });
  assert.ok(active.status === "connected");
  const server = createBackendServer({ token, images, service, persistentChat, models, context, sessions });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api/v${API_VERSION}`;
  const headers = { Authorization: `Bearer ${token}`, [CLIENT_SESSION_HEADER]: active.credential };
  const get = (route: string) => fetch(base + route, { headers });
  const post = (route: string, body: unknown) => fetch(base + route, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const upload = (bytes: Buffer) => fetch(base + "/images", {
    method: "POST", headers: { ...headers, "content-type": "application/octet-stream" }, body: new Uint8Array(bytes),
  });
  async function save(bytes: Buffer) {
    const response = await upload(bytes);
    assert.equal(response.status, 201);
    return ImageInfoSchema.parse(await response.json());
  }
  async function download(info: ImageInfo) {
    const response = await get("/images/" + info.id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, info.byteSize);
    return bytes;
  }
  function takeover() {
    const attemptId = randomUUID();
    const occupied = sessions.acquire({ attemptId });
    assert.ok(occupied.status === "occupied");
    sessions.acquire({ attemptId, replaceOccupancyId: occupied.occupancyId });
  }
  async function stop() {
    await Promise.all([service.stop(), persistentChat.stop()]);
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    storage.close();
  }
  return { base, headers, get, post, upload, save, download, takeover, requests, service, persistentChat, context, stop };
}

for (const persistent of [false, true]) {
  test(`${persistent ? "persistent" : "ordinary"} chat preserves ordered image references, retries and text-only history after restart`, async t => {
    const path = await directory(t);
    let api = await start(path);
    t.after(() => api.stop());
    const id = persistent ? undefined : api.service.createConversation().id;
    const scope = id ? "/conversations/" + id : "/persistent-chat";
    const route = scope + "/messages";
    const left = await api.save(await png("red"));
    const right = await api.save(await png("blue"));
    assert.deepEqual(await api.save(await png("red")), left);
    const first = await api.download(left);
    const second = await api.download(right);
    assert.notDeepEqual(first, second);
    const input = { requestId: randomUUID(), imageIds: [right.id, left.id] };
    const [submit, retry] = await Promise.all([api.post(route, input), api.post(route, input)]);
    assert.equal(submit.status, 202);
    assert.equal(retry.status, 202);
    const run = await submit.json();
    assert.deepEqual(run.images, [right, left]);
    assert.equal((await retry.json()).id, run.id);
    for (const change of [{ text: "another" }, { imageIds: [left.id, right.id] }, { imageIds: [left.id, left.id] }]) {
      assert.equal((await api.post(route, { ...input, ...change })).status, 409);
    }
    assert.equal(api.requests.length, 1);
    const parts = [second, first].map(bytes => ({ type: "image", mimeType: "image/webp", data: bytes.toString("base64") }));
    assert.deepEqual(api.requests[0]?.at(-1), { role: "user", content: parts });
    const status = await (await api.get((id ? "" : scope) + "/runs/" + run.id)).json();
    assert.equal(status.status, "completed");
    assert.ok(!JSON.stringify(status).includes(first.toString("base64")));
    assert.equal((await (await api.get(scope + "/request-records")).json())[0].inputPreview, "[图片]");
    await api.stop();
    const db = new DatabaseSync(resolve(path, "alice.sqlite"), { readOnly: true });
    const table = persistent ? "persistent_chat_events" : "session_chat_events";
    const rows = db.prepare(`SELECT text, payload_json, extra_json FROM ${table} WHERE kind='user_message'`).all();
    db.close();
    api = await start(path);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.text, "");
    assert.deepEqual(JSON.parse(String(rows[0]?.payload_json)), { temporary: [], permanent: [], images: [right, left] });
    for (const part of parts) assert.ok(!JSON.stringify(rows).includes(part.data));
    const detail = await (await api.get(scope)).json();
    const message = id ? detail.messages[0] : detail.entries[0];
    if (id) assert.equal(detail.conversation.title, "[图片]");
    assert.equal(message.text, "");
    assert.deepEqual(message.images, [right, left]);
    assert.deepEqual(await api.download(right), second);
    assert.ok(!JSON.stringify(detail).includes(first.toString("base64")));
    const preview = await (await api.post("/context/preview", {
      usage: id ? "session-chat" : "persistent-chat", conversationId: id, items: {}, itemId: "rule.history",
    })).json();
    assert.deepEqual(preview.sections[0].imageCounts, { full: 2, placeholders: 0, missing: 0 });
    const history = preview.sections[0].text;
    assert.ok(history.includes(right.id) && history.indexOf(right.id) < history.indexOf(left.id));
    assert.ok(!history.includes(first.toString("base64")));
    await api.context.saveProfile(id ? "session-chat" : "persistent-chat", {
      items: { "rule.message-time": 2 }, history: { enabled: true, userImages: "placeholder", toolImages: 1 },
    });
    assert.equal((await api.post(route, { requestId: randomUUID(), text: "describe", imageIds: [right.id] })).status, 202);
    const messages = api.requests[0];
    assert.ok(messages);
    assert.match(String(messages.find(m => m.role === "user")?.content), /历史图片/);
    const content = messages.at(-1)?.content;
    assert.ok(Array.isArray(content) && content[0]?.type === "text");
    assert.match(content[0].text, /timestamp.*describe/s);
    assert.deepEqual(content.slice(1), parts.slice(0, 1));
    await rm(resolve(path, "images/user", left.id + ".webp"));
    assert.equal((await api.get("/images/" + left.id)).status, 404);
    assert.equal((await (await api.post(route, input)).json()).id, run.id);
    assert.equal((await api.post(route, { ...input, requestId: randomUUID() })).status, 404);
    assert.equal(api.requests.length, 1);
    assert.equal((await api.post(route, { requestId: randomUUID(), text: "continue" })).status, 202);
    assert.match(JSON.stringify(api.requests[1]), /timestamp/);
    assert.ok(!JSON.stringify(api.requests[1]).includes(second.toString("base64")));
  });
}

async function waitForPersistentRun(chat: PersistentChatService) {
  let run = chat.detail().entries.at(-1)!.run;
  const signal = AbortSignal.timeout(3000);
  while (run.status === "running" && !signal.aborted) {
    run = await chat.waitForUpdate(run.id, run.updatedAt, signal);
  }
  return run;
}

test("a new oversized upload batch is refused before registration and history counts toward the next request", async t => {
  const path = await directory(t);
  const store = new FileImageStore(resolve(path, "images"));
  const api = await start(path, store);
  t.after(api.stop);
  const image = await api.save(await png("red"));
  const route = "/persistent-chat/messages";
  const first = { requestId: randomUUID(), imageIds: [image.id, image.id, image.id] };
  assert.equal((await api.post(route, first)).status, 202);
  assert.equal((await waitForPersistentRun(api.persistentChat)).status, "completed");

  // Reuse one buffer to simulate 16 MiB per encoded image without giant image fixtures.
  const bytes = Buffer.alloc(12 * 1024 * 1024);
  const read = t.mock.method(store, "read", async () => ({ info: { ...image, byteSize: bytes.length }, bytes }));
  const large = { requestId: randomUUID(), imageIds: Array<string>(6).fill(image.id) };
  const refused = await api.post(route, large);
  assert.equal(refused.status, 413);
  assert.equal((await refused.json()).error.code, "image-request-too-large");
  assert.equal(read.mock.callCount(), 4);
  assert.equal(api.persistentChat.detail().entries.length, 1);
  assert.equal((await api.post(route, first)).status, 202);
  assert.equal(read.mock.callCount(), 4);

  assert.equal((await api.post(route, { requestId: randomUUID(), imageIds: [image.id] })).status, 202);
  const failed = await waitForPersistentRun(api.persistentChat);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.code, "image-request-too-large");
  assert.match(failed.error?.message ?? "", /48 MiB/);
  assert.equal(api.requests.length, 1);
  assert.equal(api.persistentChat.requestRecords().length, 1);
  read.mock.restore();
  assert.equal((await api.post(route, { requestId: randomUUID(), text: "继续" })).status, 202);
  assert.equal((await waitForPersistentRun(api.persistentChat)).status, "completed");
});

test("an inaccessible image store degrades historical images without blocking text followups", async t => {
  const path = await directory(t);
  const api = await start(path);
  t.after(() => api.stop());
  const image = await api.save(await png("red"));
  const route = "/persistent-chat/messages";
  assert.equal((await api.post(route, { requestId: randomUUID(), imageIds: [image.id] })).status, 202);
  assert.equal((await waitForPersistentRun(api.persistentChat)).status, "completed");
  const dir = resolve(path, "images/user");
  await rename(dir, dir + ".backup");
  await writeFile(dir, "no longer a directory");
  const preview = await (await api.post("/context/preview", {
    usage: "persistent-chat", items: {}, itemId: "rule.history",
  })).json();
  assert.deepEqual(preview.sections[0].imageCounts, { full: 0, placeholders: 1, missing: 1 });
  assert.equal((await api.post(route, { requestId: randomUUID(), text: "继续" })).status, 202);
  assert.equal((await waitForPersistentRun(api.persistentChat)).status, "completed");
  const history = api.requests[1]?.find(m => m.role === "user")?.content;
  assert.ok(typeof history === "string" && history.includes(image.id) && history.includes("文件不可用"));
});

test("real uploads use static WebP, first frame, orientation, dimensions and separate tool snapshots", async t => {
  const path = await directory(t);
  const store = new FileImageStore(resolve(path, "images"));
  const api = await start(path, store);
  t.after(api.stop);
  const large = await sharp({ create: { width: 3200, height: 400, channels: 3, background: "green" } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const portrait = await api.save(large);
  assert.deepEqual([portrait.width, portrait.height], [320, 2560]);
  const metadata = await sharp(await api.download(portrait)).metadata();
  assert.equal(metadata.format, "webp");
  assert.equal(metadata.orientation, undefined);

  for (const format of ["gif", "webp"] as const) {
    const animated = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), {
      raw: { width: 1, height: 2, pageHeight: 1, channels: 3 },
    }).toFormat(format, { delay: [100, 100] }).toBuffer();
    assert.equal((await sharp(animated).metadata()).pages, 2);
    const info = await api.save(animated);
    const output = await api.download(info);
    assert.deepEqual([info.width, info.height], [1, 1]);
    assert.equal((await sharp(output).metadata()).pages ?? 1, 1);
    const pixels = await sharp(output).raw().toBuffer();
    assert.ok(pixels[0]! > 230 && pixels[2]! < 20);
  }

  const original = await png("transparent");
  const file = resolve(path, "original.png");
  await writeFile(file, original);
  const user = await api.save(original);
  const snapshot = await store.snapshot(file, new AbortController().signal);
  assert.deepEqual(await readFile(file), original);
  assert.match(user.id, /^user_/);
  assert.match(snapshot.id, /^tool_/);
  const bytes = await api.download(snapshot);
  assert.equal((await sharp(bytes).metadata()).hasAlpha, true);
  await writeFile(file, await png("blue"));
  assert.deepEqual(await api.download(snapshot), bytes);
  assert.deepEqual(await readFile(resolve(path, "images/tool", snapshot.id + ".webp")), bytes);
  assert.deepEqual(await readFile(resolve(path, "images/user", user.id + ".webp")), bytes);
});

test("invalid uploads, excessive size, invalid references and expired credentials do not submit a message", async t => {
  const path = await directory(t);
  const api = await start(path);
  t.after(api.stop);
  const info = await api.save(await png("red"));
  assert.equal((await fetch(api.base + "/images/" + info.id)).status, 401);
  assert.equal((await fetch(api.base + "/images", { method: "POST", headers: { Authorization: api.headers.Authorization } })).status, 410);
  assert.equal((await api.upload(Buffer.from("not a picture"))).status, 422);
  // An oversized IHDR with a valid checksum exercises the pixel limit without allocating a giant bitmap.
  const oversized = await png("red");
  oversized.writeUInt32BE(10000, 16);
  oversized.writeUInt32BE(5001, 20);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  const metadata = await sharp(oversized, { limitInputPixels: false }).metadata();
  assert.ok(metadata.width * metadata.height > 50_000_000);
  assert.equal((await api.upload(oversized)).status, 422);
  assert.equal((await api.upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>'))).status, 422);
  assert.equal((await api.upload(Buffer.alloc(MAX_IMAGE_BYTES + 1))).status, 413);
  assert.equal((await api.get("/images/..%2Foutside")).status, 400);
  const invalidIds = [[], Array(11).fill(info.id), ["../path"], [info.id.replace("user_", "tool_")]];
  for (const imageIds of invalidIds) {
    assert.equal((await api.post("/persistent-chat/messages", { requestId: randomUUID(), imageIds })).status, 400);
  }
  await writeFile(resolve(path, "images/user", info.id + ".webp"), "damaged");
  assert.equal((await api.post("/persistent-chat/messages", { requestId: randomUUID(), imageIds: [info.id] })).status, 422);
  assert.deepEqual(api.persistentChat.detail().entries, []);
  assert.deepEqual(api.requests, []);
});

test("takeover before image publication or message registration discards old client work", async t => {
  for (const atUpload of [true, false]) {
    const path = await directory(t);
    const store = new FileImageStore(resolve(path, "images"));
    const api = await start(path, store);
    t.after(api.stop);
    const bytes = await png("green");
    if (atUpload) {
      const save = store.save.bind(store);
      t.mock.method(store, "save", (source: "user", input: Buffer, check: () => void) => save(source, input, () => {
        if (++checks === 3) api.takeover();
        check();
      }));
      let checks = 0;
      assert.equal((await api.upload(bytes)).status, 410);
      assert.deepEqual(await readdir(resolve(path, "images/user")), []);
    } else {
      const info = await api.save(bytes);
      const read = store.read.bind(store);
      t.mock.method(store, "read", async (id: string) => {
        const loaded = await read(id);
        api.takeover();
        return loaded;
      });
      const response = await api.post("/persistent-chat/messages", { requestId: randomUUID(), imageIds: [info.id] });
      assert.equal(response.status, 410);
    }
    assert.deepEqual(api.requests, []);
    assert.deepEqual(api.persistentChat.detail().entries, []);
  }
});

test("v13 text and prefix rows survive upgrading and appending image messages", async t => {
  const path = await directory(t);
  const file = resolve(path, "alice.sqlite");
  const storage = openSqliteStorage(file);
  const entry = storage.persistentChat.startRun({
    requestId: randomUUID(), status: "running", turns: 0, content: [], providerId: "fixture", model: "test-model",
    createdAt: 1, updatedAt: 1,
  }, "original", { temporary: [], permanent: [{ ruleId: "rule.message-time", position: 0, data: { timestamp: "old" } }] });
  storage.persistentChat.finishRun({ ...entry, status: "completed", finishedAt: 2, updatedAt: 2 });
  storage.close();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=13");
  db.close();
  const api = await start(path);
  t.after(api.stop);
  const image = await api.save(await png("yellow"));
  const response = await api.post("/persistent-chat/messages", { requestId: randomUUID(), imageIds: [image.id] });
  assert.equal(response.status, 202);
  const detail = await (await api.get("/persistent-chat")).json();
  assert.equal(detail.entries[0].text, "original");
  assert.equal(detail.entries[0].userPrefix.permanent[0].data.timestamp, "old");
  assert.deepEqual(detail.entries[1].images, [image]);
  assert.match(JSON.stringify(api.requests[0]), /original/);
});
