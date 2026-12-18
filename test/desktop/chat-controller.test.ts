import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationDetail, ExecutionSnapshot, RunSnapshot, RunSubmission } from "../../src/api/contracts.ts";
import type { BridgeResult, DesktopBridge, RunReference, RunUpdate } from "../../src/desktop/bridge.ts";
import { ChatController } from "../../src/desktop/chat-controller.ts";
import { RendererSession } from "../../src/desktop/renderer-session.ts";

const ok = <T>(value: T): BridgeResult<T> => ({ ok: true, value });
const ordinary = { id: "00000000-0000-4000-8000-000000000001", title: "会话", createdAt: 1, updatedAt: 1 };
const active: RunSnapshot = {
  id: "1", conversationId: ordinary.id, requestId: "request", providerId: "mock", model: "mock",
  status: "running", turns: 0, createdAt: 1, updatedAt: 2, content: [],
};
const history = (...runs: RunSnapshot[]): ConversationDetail => ({ conversation: ordinary, messages: [], runs });

function fixture(overrides: Partial<DesktopBridge> = {}) {
  const session = new RendererSession();
  const watched: (RunReference | undefined)[] = [];
  const confirmed: { text: string; revision: number }[] = [];
  const errors: unknown[] = [];
  let emit: (update: RunUpdate) => void = () => assert.fail("missing run listener");
  const chat = new ChatController({
    conversations: async () => ok([ordinary]),
    createConversation: async () => ok(ordinary),
    conversation: async () => ok(history(active)),
    persistentChat: async () => ok({ entries: [{ text: "常驻消息", run: { ...active, requestId: "persistent" } }] }),
    uploadImage: async () => assert.fail("unexpected upload"),
    submit: async () => assert.fail("unexpected submission"),
    submitPersistentChat: async () => assert.fail("unexpected persistent submission"),
    cancel: async () => assert.fail("unexpected cancellation"),
    watch: async target => { watched.push(target); return ok(undefined); },
    onRun(handler) { emit = handler; return () => {}; },
    ...overrides,
  }, session, {
    change() {}, selected() {}, focus() {}, requestsChanged() {},
    confirmed(text, revision) { confirmed.push({ text, revision }); },
    error(error) { if (error) errors.push(error); },
  });
  return { chat, session, watched, confirmed, errors, emit };
}

test("late history and events cannot take over the selected chat even if run IDs match", async () => {
  const pending = Promise.withResolvers<BridgeResult<ConversationDetail>>();
  const { chat, emit, watched } = fixture({ conversation: () => pending.promise });
  const selection = chat.select(ordinary.id);
  assert.ok(chat.state.loading);
  await chat.select("persistent-chat");
  pending.resolve(ok(history(active)));
  await selection;
  emit({ scope: "conversation", run: { ...active, updatedAt: 10, status: "completed" } });
  assert.equal(chat.state.selected, "persistent-chat");
  assert.equal(chat.state.currentRun?.requestId, "persistent");
  assert.equal(chat.state.loading, false);
  assert.deepEqual(watched, [{ scope: "persistent-chat", id: "1" }]);
});

test("an older snapshot and a delayed history refresh cannot roll back a finished run", async () => {
  const { chat, emit } = fixture();
  await chat.initialize();
  const finished: ExecutionSnapshot = { ...active, status: "completed", turns: 1, updatedAt: 5 };
  emit({ scope: "conversation", run: finished });
  emit({ scope: "conversation", run: { ...active, status: "cancelling", updatedAt: 6 } });
  emit({ scope: "conversation", run: { ...active, status: "cancelled", updatedAt: 3 } });
  await chat.refresh();
  assert.ok(chat.canSend);
  assert.deepEqual(chat.state.currentRun, finished);
  assert.deepEqual(chat.state.detail?.runs, [finished]);
});

test("cancelling twice shares the pending operation and switching chats isolates its reply", async () => {
  const pending = Promise.withResolvers<BridgeResult<ExecutionSnapshot>>();
  const cancelled: RunReference[] = [];
  const { chat } = fixture({ cancel(target) { cancelled.push(target); return pending.promise; } });
  await chat.initialize();
  const first = chat.cancel();
  assert.equal(chat.canCancel, false);
  await chat.cancel();
  assert.deepEqual(cancelled, [{ scope: "conversation", id: active.id }]);
  await chat.select("persistent-chat");
  assert.equal(chat.canCancel, true);
  pending.resolve(ok({ ...active, status: "cancelled", updatedAt: 3 }));
  await first;
  assert.equal(chat.state.currentRun?.requestId, "persistent");
  assert.equal(chat.canCancel, true);
});

test("a submission acknowledged after switching chats cannot clear the visible draft", async () => {
  const receipt = Promise.withResolvers<BridgeResult<RunSubmission>>();
  let requestId = "";
  const { chat, confirmed } = fixture({
    conversation: async () => ok(history()),
    submit(_id, input) { requestId = input.requestId; return receipt.promise; },
  });
  await chat.initialize();
  const sending = chat.send("草稿", 3);
  await chat.select("persistent-chat");
  receipt.resolve(ok({ ...active, requestId }));
  await sending;
  assert.deepEqual(confirmed, []);
  assert.equal(chat.state.currentRun?.requestId, "persistent");
  assert.equal(chat.state.sending, false);
});

test("a new backend can submit identical text while the previous backend still owes a receipt", async () => {
  const pending = Promise.withResolvers<BridgeResult<RunSubmission>>();
  const ids: string[] = [];
  const { chat, session, confirmed, errors } = fixture({
    conversation: async () => ok(history()),
    submit(_id, { requestId }) {
      ids.push(requestId);
      return ids.length === 1 ? pending.promise : Promise.resolve(ok({ ...active, requestId }));
    },
  });
  await chat.initialize();
  const first = chat.send("同一段话", 1);
  session.invalidate();
  chat.startConnecting();
  chat.reset();
  await chat.initialize();
  await chat.send("同一段话", 2);
  pending.resolve(ok({ ...active, requestId: ids[0]! }));
  await first;
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(confirmed, [{ text: "同一段话", revision: 2 }]);
  assert.equal(chat.state.currentRun?.requestId, ids[1]);
  assert.deepEqual(errors, []);
});

const image = (byte: number) => new File([new Uint8Array([byte])], "same-name.png", { type: "image/png" });
const info = (byte: number) => ({
  id: "user_" + byte.toString().repeat(64), width: 1, height: 1, byteSize: 1, mimeType: "image/webp" as const,
});

for (const persistent of [false, true]) {
  test(`${persistent ? "persistent" : "ordinary"} history can confirm an image retry during upload without a second submission`, async () => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const ids: string[] = [];
    const completed = () => ({ ...active, requestId: ids[0]!, status: "completed" as const, finishedAt: 3, updatedAt: 3 });
    const submit = async ({ requestId }: { requestId: string }) => {
      ids.push(requestId);
      return { ok: false as const, error: "响应丢失" };
    };
    const { chat, confirmed } = fixture({
      conversation: async () => ok(ids.length ? history(completed()) : history()),
      persistentChat: async () => ok({ entries: ids.length ? [{ text: "", images: [info(1)], run: completed() }] : [] }),
      uploadImage: async () => {
        if (ids.length) { started.resolve(); await resume.promise; }
        return ok(info(1));
      },
      submit: (_id, message) => submit(message), submitPersistentChat: submit,
    });
    await chat.select(persistent ? "persistent-chat" : ordinary.id);
    await chat.send("", 1, [image(1)]);
    const retry = chat.send("", 1, [image(1)]);
    await started.promise;
    await chat.refresh();
    resume.resolve();
    await retry;
    assert.deepEqual(confirmed, [{ text: "", revision: 1 }]);
    assert.equal(ids.length, 1);
    assert.ok(chat.canSend);
    await chat.send("", 2, [image(1)]);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
  });

  test(`${persistent ? "persistent" : "ordinary"} retries depend on ordered image content, including same-name replacements`, async () => {
    const ids: string[] = [];
    const submit = async (message: { requestId: string }) => {
      ids.push(message.requestId);
      return { ok: false as const, error: "响应丢失" };
    };
    const { chat, confirmed } = fixture({
      conversation: async () => ok(history()),
      persistentChat: async () => ok({ entries: [] }),
      uploadImage: async bytes => ok(info(new Uint8Array(bytes)[0]!)),
      submit: (_id, message) => submit(message), submitPersistentChat: submit,
    });
    await chat.select(persistent ? "persistent-chat" : ordinary.id);
    await chat.send("相同文字", 1, [image(1), image(2)]);
    await chat.send("相同文字", 2, [image(1), image(2)]);
    await chat.send("相同文字", 3, [image(2), image(1)]);
    await chat.send("相同文字", 4, [image(1), image(3)]);
    await chat.send("相同文字", 5);
    assert.equal(ids.length, 5);
    assert.equal(ids[0], ids[1]);
    assert.equal(new Set(ids).size, 4);
    assert.deepEqual(confirmed, []);
  });
}

test("a cancelled or stale upload cannot send a message, start the next upload or clear a draft", async () => {
  for (const action of ["cancel", "select", "reset"]) {
    const started = Promise.withResolvers<void>();
    const result = Promise.withResolvers<BridgeResult<ReturnType<typeof info>>>();
    let uploads = 0;
    let submissions = 0;
    const { chat, session, confirmed, errors } = fixture({
      conversation: async () => ok(history()),
      uploadImage: () => { uploads++; started.resolve(); return result.promise; },
      submit: async () => { submissions++; return ok(active); },
    });
    await chat.initialize();
    const pending = chat.send("", 1, [image(1), image(2)]);
    await started.promise;
    assert.ok(chat.state.uploading);
    if (action === "cancel") await chat.cancel();
    else if (action === "select") await chat.select("persistent-chat");
    else { session.invalidate(); chat.reset(); }
    result.resolve(ok(info(1)));
    await pending;
    assert.equal(uploads, 1);
    assert.equal(submissions, 0);
    assert.equal(chat.state.sending, false);
    assert.deepEqual(confirmed, []);
    assert.deepEqual(errors, []);
  }
});
