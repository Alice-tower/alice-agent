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
