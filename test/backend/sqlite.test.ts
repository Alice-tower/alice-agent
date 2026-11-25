import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { markRunInterrupted } from "../../src/run-execution/index.ts";
import { openSqliteStorage, type RunRecord } from "../../src/storage/index.ts";
import { SqliteChatEvents } from "../../src/storage/chat-events.ts";

async function databasePath(t: TestContext) {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/sqlite-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return resolve(directory, "chat.sqlite");
}

test("fresh databases store assistant content once and keep only current tables", async t => {
  const path = await databasePath(t);
  const storage = openSqliteStorage(path);
  const store = storage.chat;
  let runId: string;
  let sessionId: string;
  try {
    const conversation = store.createConversation();
    sessionId = conversation.id;
    const input = { requestId: randomUUID(), text: "question" };
    const run = store.startRun({
      conversationId: sessionId, requestId: input.requestId, providerId: "mock", model: "mock",
      status: "running", turns: 0, createdAt: 1, updatedAt: 1, content: [],
    }, input);
    runId = run.id;
    const progressed = {
      ...run, turns: 1, updatedAt: 2, messageCreatedAt: 2,
      content: [{ type: "reasoning" as const, turn: 1, index: 0, text: "checking" }, { type: "text" as const, turn: 1, index: 1, text: "answer" }],
    };
    store.updateRun(progressed, undefined, { type: "assistant-message", turn: 1, message: { role: "assistant", content: [
      { type: "reasoning", text: "checking" }, { type: "text", text: "answer" },
    ] } });
    store.finishRun({ ...progressed, status: "completed", finishedAt: 3, updatedAt: 3 });
    const detail = store.conversation(sessionId);
    assert.ok(detail);
    assert.deepEqual(detail.messages.map(message => [message.role, message.runId, message.createdAt]), [
      ["user", runId, 1], ["assistant", runId, 2],
    ]);
    assert.equal(Object.hasOwn(detail.messages[1] ?? {}, "text"), false);
    assert.deepEqual(detail.runs[0]?.content, progressed.content);
  } finally { storage.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name),
      ["persistent_chat_events", "persistent_chat_state", "session_chat_events", "session_chat_state"]);
    const eventColumns = [
      "id", "run_id", "ref_event_id", "request_id", "direction", "kind", "turn", "created_at", "updated_at",
      "started_at", "finished_at", "tool_name", "text", "payload_json", "extra_json",
    ];
    assert.deepEqual(db.prepare("PRAGMA table_info(persistent_chat_events)").all().map(row => row.name).sort(), [...eventColumns].sort());
    assert.deepEqual(db.prepare("PRAGMA table_info(session_chat_events)").all().map(row => row.name).sort(), [...eventColumns, "session_id"].sort());
    assert.deepEqual(db.prepare("PRAGMA table_info(session_chat_state)").all().map(row => row.name).sort(), [
      "session_id", "title", "created_at", "updated_at", "run_status", "active_run_id",
    ].sort());
    assert.deepEqual(db.prepare("SELECT id, active_run_id, run_status FROM persistent_chat_state").all().map(row => ({ ...row })),
      [{ id: 1, active_run_id: null, run_status: "idle" }]);
    assert.deepEqual(db.prepare("SELECT session_id, title, active_run_id, run_status FROM session_chat_state").all().map(row => ({ ...row })),
      [{ session_id: sessionId, title: "question", active_run_id: null, run_status: "idle" }]);
    assert.deepEqual(db.prepare("SELECT id, run_id, session_id, kind, text FROM session_chat_events ORDER BY id").all()
      .map(row => [row.id === row.run_id, row.run_id, row.session_id, row.kind, row.text]), [
      [true, Number(runId), sessionId, "user_message", "question"],
      [false, Number(runId), sessionId, "assistant_reasoning", "checking"],
      [false, Number(runId), sessionId, "assistant_text", "answer"],
    ]);
  } finally { db.close(); }
});

test("old databases are rejected without migration or automatic deletion", async t => {
  const path = await databasePath(t);
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE old_records(value TEXT); INSERT INTO old_records VALUES('preserved'); PRAGMA user_version=4;");
  old.close();
  assert.throws(() => openSqliteStorage(path), /Unsupported database version/);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(db.prepare("SELECT value FROM old_records").get()?.value, "preserved");
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ["old_records"]);
  } finally { db.close(); }
});

test("session state and events cannot reference a different session's run or call", async t => {
  const path = await databasePath(t);
  const storage = openSqliteStorage(path);
  const { chat } = storage;
  const startSession = () => {
    const conversationId = chat.createConversation().id;
    const input = { requestId: randomUUID(), text: "question" };
    return chat.startRun({
      conversationId, requestId: input.requestId, providerId: "mock", model: "mock",
      status: "running", turns: 0, createdAt: 1, updatedAt: 1, content: [],
    }, input);
  };
  let firstRun: RunRecord;
  let secondRun: RunRecord;
  try {
    firstRun = startSession();
    secondRun = startSession();
    chat.updateRun({ ...firstRun, turns: 1, updatedAt: 2 }, undefined, {
      type: "assistant-message", turn: 1,
      message: { role: "assistant", content: [{ type: "tool-call", id: "call-a", name: "clock", arguments: {} }] },
    });
  } finally { storage.close(); }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    assert.throws(() => db.prepare("UPDATE session_chat_state SET active_run_id=? WHERE session_id=?")
      .run(Number(firstRun.id), secondRun.conversationId), /FOREIGN KEY constraint failed/);
    assert.throws(() => db.prepare(`
      INSERT INTO session_chat_events(session_id,run_id,direction,kind,turn,created_at,updated_at,text)
      VALUES (?,?,'output','assistant_text',1,2,2,'cross-session output')
    `).run(secondRun.conversationId, Number(firstRun.id)), /FOREIGN KEY constraint failed/);
    const callId = db.prepare("SELECT id FROM session_chat_events WHERE session_id=? AND kind='tool_call'")
      .get(firstRun.conversationId)?.id;
    assert.ok(typeof callId === "number");
    assert.throws(() => db.prepare(`
      INSERT INTO session_chat_events(session_id,run_id,ref_event_id,direction,kind,turn,created_at,updated_at,text)
      VALUES (?,?,?,'input','tool_result',1,3,3,'cross-session result')
    `).run(secondRun.conversationId, Number(secondRun.id), callId), /FOREIGN KEY constraint failed/);
  } finally { db.close(); }
});

test("interruption commits terminal event outcomes with the singleton state", async t => {
  const path = await databasePath(t);
  openSqliteStorage(path).close();
  const db = new DatabaseSync(path);
  try {
    const store = new SqliteChatEvents(db);
    const run = store.startRun({
      requestId: randomUUID(), providerId: "mock", model: "mock",
      status: "running", turns: 0, content: [], createdAt: 1, updatedAt: 1,
    }, "question");
    assert.deepEqual({ ...db.prepare("SELECT id, run_id FROM persistent_chat_events WHERE id=?").get(Number(run.id)) },
      { id: Number(run.id), run_id: Number(run.id) });
    store.updateRun({ ...run, turns: 1, updatedAt: 2 }, undefined, {
      type: "assistant-message", turn: 1,
      message: { role: "assistant", content: [{ type: "tool-call", id: "call-a", name: "clock", arguments: {} }] },
    });
    const tool = {
      type: "tool" as const, callId: "call-a", name: "clock", arguments: "{}", status: "running" as const, registeredAt: 3, startedAt: 4,
    };
    const started = { ...run, turns: 1, updatedAt: 4, content: [tool] };
    store.registerTool(run, { turn: 1, toolCallId: tool.callId, name: tool.name }, tool.registeredAt);
    store.updateRun(started, { type: "started", turn: 1, tool });
    store.markCancelling({ ...started, updatedAt: 5, status: "cancelling" });
    const active = store.activeRun();
    assert.ok(active);
    assert.equal(active.status, "cancelling");
    db.exec(`
      CREATE TEMP TRIGGER reject_idle BEFORE UPDATE ON persistent_chat_state WHEN NEW.run_status = 'idle'
      BEGIN SELECT RAISE(ABORT, 'state write failed'); END;
    `);
    markRunInterrupted(active);
    assert.throws(() => store.finishRun(active), /state write failed/);
    assert.equal(store.activeRun()?.status, "cancelling");
    assert.deepEqual(store.run(run.id)?.content, [tool]);
    db.exec("DROP TRIGGER reject_idle");

    store.finishRun(active);
    assert.equal(store.activeRun(), undefined);
    assert.deepEqual(store.run(run.id)?.content, [{ ...tool, status: "unknown" }]);
    const saved = db.prepare(`
      SELECT json_extract(extra_json, '$.outcome') AS outcome,
        json_extract(extra_json, '$.registeredAt') AS registered_at, started_at, finished_at
      FROM persistent_chat_events WHERE run_id=? AND kind='tool_call'
    `).get(Number(run.id));
    assert.deepEqual({ ...saved }, { outcome: "unknown", registered_at: 3, started_at: 4, finished_at: null });
    assert.equal(store.run(run.id)?.error?.code, "interrupted");
    assert.equal(db.prepare("SELECT count(*) AS total FROM persistent_chat_events WHERE kind='tool_result'").get()?.total, 0);
  } finally { db.close(); }
});
