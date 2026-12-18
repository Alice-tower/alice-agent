import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import sharp from "sharp";
import { isRunActive, type ExecutionSnapshot, type HistorySettings, type ImageInfo } from "../../src/api/contracts.ts";
import { backendViewImage } from "../../src/backend/index.ts";
import { ContextService } from "../../src/context/index.ts";
import { PersistentChatService } from "../../src/persistent-chat/index.ts";
import { ProviderRegistry, type JsonObject } from "../../src/provider/index.ts";
import { RunService } from "../../src/runs/index.ts";
import { createPiRuntime } from "../../src/runtime/index.ts";
import { FileImageStore, openSqliteStorage } from "../../src/storage/index.ts";
import { chunk } from "../provider/fixture.ts";

const webp = (background: string) => sharp({ create: { width: 24, height: 10, channels: 3, background } }).webp().toBuffer();

async function setup(t: TestContext) {
  await mkdir("tmp", { recursive: true });
  const dir = await mkdtemp(resolve("tmp/view-image-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const images = new FileImageStore(resolve(dir, "images"));
  const file = resolve(dir, "sample.webp");
  const source = await webp("red");
  await writeFile(file, source);
  return { images, file, source, dir };
}

function reply(vertex: boolean, calls: JsonObject[], turn: number) {
  const event = vertex ? { candidates: [{ finishReason: "STOP", content: { parts: calls.length
    ? calls.map((args, i) => ({ functionCall: { id: `call-${turn}-` + i, name: "view_image", args }, thoughtSignature: "c2lnbmF0dXJl" }))
    : [{ text: "done" }] } }] } : calls.length
    ? chunk({ role: "assistant", tool_calls: calls.map((args, index) => ({
      index, id: `call-${turn}-` + index, type: "function", function: { name: "view_image", arguments: JSON.stringify(args) },
    })) }, "tool_calls") : chunk({ content: "done" }, "stop");
  return new Response(`data: ${JSON.stringify(event)}\n\n${vertex ? "" : "data: [DONE]\n\n"}`, {
    headers: { "content-type": "text/event-stream" },
  });
}

for (const protocol of ["openai-chat", "deepseek", "google-vertex"]) {
  test(`${protocol} attaches one snapshot to the original tool result, deduplicates and reopens by ID`, async t => {
    const { dir, images, file, source } = await setup(t);
    let vertex = protocol === "google-vertex";
    let provider = new ProviderRegistry().add({ id: randomUUID(), protocol,
      ...(vertex ? { baseUrl: "https://aiplatform.googleapis.com", settings: { location: "global" },
        serviceAccount: { projectId: "fixture-project", clientEmail: "fixture@example.com",
          privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
      } : { baseUrl: "https://fixture.invalid/v1", apiKey: "fixture-key" }),
    });
    const model = vertex ? "gemini-4-neon" : protocol === "deepseek" ? "deepseek-flash" : "test-model";
    let policy = { id: randomUUID(), providerId: provider.id, name: "fixture", providerName: protocol, model, parameters: {} };
    const bodies: string[] = [];
    let queue: JsonObject[][] = [];
    let turn = 0;
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init: RequestInit) => {
      if (new URL(url instanceof Request ? url.url : url).hostname === "oauth2.googleapis.com") {
        return Response.json({ access_token: "mock", token_type: "Bearer", expires_in: 3600 });
      }
      bodies.push(String(init.body));
      return reply(vertex, queue.shift() ?? [], ++turn);
    });
    const path = resolve(dir, "chat.sqlite");
    const storage = openSqliteStorage(path);
    const registration = backendViewImage(images);
    const context = new ContextService({ catalog: storage.contextCatalog, tools: [registration],
      readHistoryImage: id => images.historyBytes(id),
      profiles: { load: async () => undefined, save: async () => {} } });
    await context.initialize();
    const shared = { models: { resolve: () => ({ provider, policy }) }, runtime: createPiRuntime(), context };
    const chat = new RunService({ ...shared, store: storage.chat });
    const persistent = new PersistentChatService({ ...shared, store: storage.persistentChat });
    let closed = false;
    async function close() {
      if (closed) return;
      await Promise.all([chat.stop(), persistent.stop()]);
      storage.close();
      closed = true;
    }
    t.after(close);
    const id = chat.createConversation().id;
    for (const usage of ["session-chat", "persistent-chat", "scheduled-task"] as const) {
      assert.equal(context.profile(usage).items[registration.id], false);
    }
    const off = context.prepareRun({ usage: "session-chat", userMessage: "test", createdAt: 1,
      readHistory: () => ({ messages: [], runs: [] }), readPreviousInputAt: () => undefined });
    assert.deepEqual(off.allowedTools, []);
    assert.deepEqual(off.tools, []);
    const items = { [registration.id]: true };
    const history = { enabled: true, userImages: "placeholder", toolImages: "placeholder" } as const;
    await context.saveProfile("session-chat", { items, history });
    assert.equal(context.profile("persistent-chat").items[registration.id], false);
    await context.saveProfile("persistent-chat", { items, history });
    async function send(calls: JsonObject[][], pinned = false, userImage?: ImageInfo) {
      // Reuse the same call IDs across tasks, including history with visible images.
      turn = 0;
      queue = [...calls];
      const input = { requestId: randomUUID(), text: "看图", ...(userImage && {
        imageIds: [userImage.id], loadedImages: [await images.read(userImage.id)],
      }) };
      let run: ExecutionSnapshot = pinned ? persistent.submit(input) : chat.submit(id, input);
      const signal = AbortSignal.timeout(5000);
      while (isRunActive(run.status) && !signal.aborted) {
        run = await (pinned ? persistent : chat).waitForUpdate(run.id, run.updatedAt, signal);
      }
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(run.turns, calls.length + 1);
      assert.ok(run.content.some(item => item.type === "text" && item.text === "done"));
      return run.content.filter(item => item.type === "tool");
    }
    const [first, repeat, later] = await send([[{ path: file }, { path: file }], [{ path: file }]]);
    assert.ok(first?.image);
    assert.match(first.image.id, /^tool_/);
    assert.ok(first.registeredAt && first.startedAt && first.registeredAt <= first.startedAt);
    assert.deepEqual(await readFile(file), source);
    for (const duplicate of [repeat, later]) {
      assert.equal(duplicate?.image, undefined);
      assert.match(duplicate?.output ?? "", /无需重读/);
    }
    const old = await images.read(first.image.id);
    assert.equal(bodies[1]?.split(old.bytes.toString("base64")).length, 2);
    const messages = storage.chat.history(id);
    assert.deepEqual(messages.map(message => message.role), ["user", "assistant", "tool", "tool", "assistant", "tool", "assistant"]);
    assert.ok(JSON.stringify(messages[2]).includes(first.image.id));
    assert.ok(!JSON.stringify(messages).includes(old.bytes.toString("base64")));
    assert.deepEqual(chat.conversation(id).runs[0]?.content.filter(item => item.type === "tool")[0]?.image, first.image);

    await writeFile(file, await webp("blue"));
    const [reopened, changed, missing] = await send([[{ image_id: first.image.id }, { path: file }, { path: file + ".missing" }]]);
    assert.deepEqual(reopened?.image, first.image);
    assert.equal(reopened?.callId, first.callId);
    assert.ok(changed?.image && changed.image.id !== first.image.id);
    assert.match(missing?.output ?? "", /找不到/);
    assert.deepEqual(await images.read(first.image.id), old);
    assert.ok(bodies.at(-1)?.includes(old.bytes.toString("base64")));
    assert.ok(bodies.at(-1)?.includes((await images.read(changed.image.id)).bytes.toString("base64")));

    const user = await images.save("user", source, () => {});
    const [visible, sameBytes] = await send([[{ image_id: user.id }, { image_id: first.image.id }]], true, user);
    assert.match(visible?.output ?? "", /无需重读/);
    assert.match(sameBytes?.output ?? "", /无需重读/);
    const [fromUser] = await send([[{ image_id: user.id }]], true);
    assert.deepEqual(fromUser?.image, user);
    assert.equal((await readdir(resolve(dir, "images/tool"))).length, 2);
    // A tool may return a user snapshot. Selection follows the message, not the file prefix.
    const preview = async (history: HistorySettings, itemId?: string) => {
      const result = await context.preview({ usage: "persistent-chat", items, history, ...persistent.contextReaders(),
        userMessage: "next", createdAt: Date.now(), itemId });
      return result.sections.find(section => section.id === "rule.history")!;
    };
    const recent = { enabled: true, userImages: 1, toolImages: 1 };
    const section = await preview(recent, "rule.history");
    assert.deepEqual(section, await preview(recent));
    const oneFull = { full: 1, placeholders: 1, missing: 0 };
    assert.deepEqual(section.imageCounts, oneFull);
    assert.deepEqual(section.images, [user]);
    assert.match(section.text!, /内容已省略[\s\S]+完整图片/);
    assert.match((await preview({ ...history, userImages: 2 })).text!, /完整图片[\s\S]+内容已省略/);
    const all = { ...recent, userImages: "all", toolImages: "all" } as const;
    assert.deepEqual((await preview(all)).imageCounts, { full: 2, placeholders: 0, missing: 0 });
    await context.saveProfile("persistent-chat", { items, history: recent });
    const [alreadyInHistory] = await send([[{ image_id: user.id }]], true);
    assert.equal(alreadyInHistory?.image, undefined);
    assert.match(alreadyInHistory?.output ?? "", /无需重读/);
    const encoded = old.bytes.toString("base64");
    assert.equal(bodies.at(-1)?.split(encoded).length, 2);
    assert.ok(bodies.at(-1)?.includes(user.id));
    const latest = persistent.requestRecords()[0]!.requests[0]!;
    const detail = persistent.requestRecord(latest.id);
    assert.deepEqual(detail.assembly.initial.history, { ...recent, imageCounts: oneFull });
    assert.ok(!detail.request.body.includes(encoded));
    // The most recent completed task had no images.
    assert.deepEqual((await preview(recent)).imageCounts, { full: 0, placeholders: 2, missing: 0 });
    // Scheduled execution reads the same target conversation with its own profile.
    const scheduled = await context.preview({ usage: "scheduled-task", items: {}, ...persistent.contextReaders(),
      userMessage: "scheduled", createdAt: Date.now(), itemId: "rule.history" });
    assert.deepEqual(scheduled.sections[0]?.imageCounts, oneFull);
    assert.match(scheduled.sections[0]?.text ?? "", /完整图片[\s\S]+内容已省略/);
    const next = protocol === "openai-chat" ? "deepseek" : "openai-chat";
    vertex = false;
    provider = new ProviderRegistry().add({ id: randomUUID(), protocol: next, baseUrl: "https://fixture.invalid/v1", apiKey: "test" });
    policy = { ...policy, providerId: provider.id, providerName: next, model: next === "deepseek" ? "deepseek-flash" : "test-model" };
    await context.saveProfile("persistent-chat", { items, history: all });
    await send([], true);
    assert.equal(bodies.at(-1)?.split(encoded).length, 3);
    await rm(resolve(dir, "images/user", user.id + ".webp"));
    const missingPreview = await preview(all);
    assert.deepEqual(missingPreview.imageCounts, { full: 0, placeholders: 2, missing: 2 });
    assert.match(missingPreview.text!, /文件不可用/);
    await send([], true);
    assert.ok(bodies.at(-1)?.includes("文件不可用"));
    await context.saveProfile("persistent-chat", { items, history: { ...all, enabled: false } });
    await send([], true);
    assert.ok(!bodies.at(-1)?.includes(user.id));
    const records = storage.chat.requestRecords(id);
    assert.equal(records.length, 2);
    for (const group of records) for (const entry of group.requests) {
      assert.ok(!storage.chat.requestRecord(id, entry.id)?.request.body.includes(old.bytes.toString("base64")));
    }
    await close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      for (const [table, count] of [["session_chat_events", 6], ["persistent_chat_events", 4]] as const) {
        const rows = db.prepare(`SELECT result.payload_json, result.text, call.tool_name FROM ${table} result
          JOIN ${table} call ON result.ref_event_id = call.id AND result.run_id = call.run_id
          WHERE result.kind='tool_result' AND call.kind='tool_call' ORDER BY result.id`).all();
        assert.equal(rows.length, count);
        const attachments = rows.flatMap(row => row.payload_json ? [JSON.parse(String(row.payload_json)).image] : []);
        assert.deepEqual(attachments, table === "session_chat_events" ? [first.image, first.image, changed.image] : [user]);
        assert.ok(rows.every(row => row.tool_name === "view_image"));
        assert.ok(!JSON.stringify(rows).includes(old.bytes.toString("base64")));
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE kind='user_message'`).get()?.n, table === "session_chat_events" ? 2 : 6);
      }
    } finally { db.close(); }
  });
}

test("view_image rejects ambiguous input, unsupported formats and unavailable files without returning bytes", async t => {
  const { images, dir, file } = await setup(t);
  const { tool } = backendViewImage(images);
  const signal = new AbortController().signal;
  const invalid = resolve(dir, "invalid.webp");
  await writeFile(invalid, "not an image");
  const cases: [JsonObject, RegExp][] = [
    [{}, /只提供/], [{ path: file, image_id: "user_" + "a".repeat(64) }, /只提供/],
    [{ path: "  " }, /只提供/], [{ path: file, extra: true }, /只提供/],
    [{ path: invalid }, /损坏/], [{ path: dir }, /普通图片|损坏/],
    [{ image_id: "../bad" }, /格式无效/], [{ image_id: "user_" + "1".repeat(64) }, /不存在/],
  ];
  for (const [args, expected] of cases) {
    const result = await tool.execute(args, signal);
    assert.equal(result.image, undefined);
    assert.equal(result.content.length, 1);
    const [part] = result.content;
    assert.ok(part?.type === "text");
    assert.match(part.text, expected);
  }
  assert.ok(!(await readdir(dir)).includes("images"));
});

test("view_image rejects a Unix socket before opening it", { skip: process.platform === "win32" }, async t => {
  const { images, dir } = await setup(t);
  const socket = createServer();
  const path = resolve(dir, "sample.sock");
  await new Promise<void>((ready, reject) => socket.once("error", reject).listen(path, ready));
  try {
    const result = await backendViewImage(images).tool.execute({ path }, new AbortController().signal);
    assert.equal(result.image, undefined);
    const [part] = result.content;
    assert.ok(part?.type === "text" && part.text.includes("普通图片文件"));
  } finally { socket.close(); }
});

test("view_image and history recover from unavailable files without masking unexpected errors", async t => {
  const { images, file } = await setup(t);
  const { tool } = backendViewImage(images);
  const signal = new AbortController().signal;
  const id = "user_" + "a".repeat(64);
  const inputs: JsonObject[] = [{ path: file }, { image_id: id }];
  const fail = async (code: string): Promise<never> => { throw Object.assign(new Error("private path"), { code }); };
  for (const code of ["EIO", "ESTALE", "ENODEV", "ENXIO"]) {
    const snapshot = t.mock.method(images, "snapshot", () => fail(code));
    const read = t.mock.method(images, "read", () => fail(code));
    for (const args of inputs) {
      const result = await tool.execute(args, signal);
      const [part] = result.content;
      assert.ok(part?.type === "text");
      assert.match(part.text, /普通图片文件|无法访问/);
      assert.doesNotMatch(part.text, /private path/);
    }
    assert.equal(await images.historyBytes(id), undefined);
    snapshot.mock.restore();
    read.mock.restore();
  }
  t.mock.method(images, "read", () => fail("ENOSPC"));
  await assert.rejects(tool.execute({ image_id: id }, signal), { code: "ENOSPC" });
  await assert.rejects(images.historyBytes(id), { code: "ENOSPC" });
});

test("view_image honours cancellation before reading or publishing a snapshot", async t => {
  const { images, file, dir } = await setup(t);
  const { tool } = backendViewImage(images);
  const controller = new AbortController();
  const save = images.save.bind(images);
  let calls = 0;
  t.mock.method(images, "save", (source: "tool", bytes: Buffer, check: () => void) => {
    calls++;
    return save(source, bytes, () => { controller.abort(); check(); });
  });
  await assert.rejects(tool.execute({ path: file }, controller.signal), { name: "AbortError" });
  await assert.rejects(tool.execute({ path: file }, controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.ok(!(await readdir(dir)).includes("images"));
});
