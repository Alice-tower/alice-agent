import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { initialSystemPrompt } from "../../src/context/index.ts";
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
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name),
      ["context_items", "model_request_records", "persistent_chat_events", "persistent_chat_state",
        "scheduled_task_plans", "scheduled_task_runs", "session_chat_events", "session_chat_state"]);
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

for (const version of [5, 6, 7]) {
  test(`version ${version} databases gain the new context catalog and preserve both chat histories`, async t => {
    const path = await databasePath(t);
    const storage = openSqliteStorage(path);
    let conversationId: string;
    try {
      conversationId = storage.chat.createConversation().id;
      const runFields = { providerId: "mock", model: "mock", status: "running" as const, turns: 0, createdAt: 1, updatedAt: 1, content: [] };
      const input = { requestId: randomUUID(), text: "session history" };
      const session = storage.chat.startRun({ ...runFields, conversationId, requestId: input.requestId }, input);
      const persistent = storage.persistentChat.startRun({ ...runFields, requestId: randomUUID() }, "persistent history");
      const completed = { status: "completed" as const, finishedAt: 2, updatedAt: 2 };
      storage.chat.finishRun({ ...session, ...completed });
      storage.persistentChat.finishRun({ ...persistent, ...completed });
    } finally { storage.close(); }

    const history = { id: "rule.history", kind: "conversation-history", configType: "integer", displayName: "History", sortOrder: 100 } as const;
    const clock = { id: "tool.backend-time", kind: "tool", configType: "boolean", displayName: "Clock", sortOrder: 100 } as const;
    const customHistory = { ...history, displayName: "Conversation history", sortOrder: 70 };
    const customClock = { ...clock, displayName: "Local time", sortOrder: 20 };
    const retired = { id: "rule.retired-clock", kind: "system-prompt", configType: "boolean", displayName: "Retired rule", sortOrder: 4 } as const;
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec("DROP TABLE scheduled_task_runs; DROP TABLE scheduled_task_plans; DROP TABLE model_request_records; DROP TABLE context_items");
      if (version >= 6) {
        const allowedKinds = version === 6 ? "'rule', 'tool'" : "'run-rule', 'inference-rule', 'tool'";
        legacy.exec(`
          CREATE TABLE context_items (
            id TEXT PRIMARY KEY NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN (${allowedKinds})),
            display_name TEXT NOT NULL,
            sort_order INTEGER NOT NULL
          ) STRICT;
        `);
        const insert = legacy.prepare("INSERT INTO context_items VALUES (?, ?, ?, ?)");
        insert.run(customHistory.id, version === 6 ? "rule" : "run-rule", customHistory.displayName, customHistory.sortOrder);
        insert.run(retired.id, version === 6 ? "rule" : "inference-rule", retired.displayName, retired.sortOrder);
        insert.run(customClock.id, "tool", customClock.displayName, customClock.sortOrder);
      }
      legacy.exec(`PRAGMA user_version=${version}`);
    } finally { legacy.close(); }

    const prefix = { id: "rule.prefix", kind: "user-prefix", configType: "string", displayName: "Prefix", sortOrder: 100 } as const;
    const migrated = openSqliteStorage(path);
    try {
      assert.deepEqual(migrated.chat.history(conversationId), [{ role: "user", content: "session history" }]);
      assert.deepEqual(migrated.persistentChat.history(), [{ role: "user", content: "persistent history" }]);
      assert.deepEqual(migrated.contextCatalog.initialize([]), version === 5 ? [initialSystemPrompt] : [
        { ...customHistory, configType: "boolean" }, initialSystemPrompt, customClock,
      ]);
      const items = migrated.contextCatalog.initialize([history, prefix, clock]);
      assert.deepEqual(items, version === 5 ? [history, initialSystemPrompt, clock, prefix] : [customHistory, initialSystemPrompt, customClock, prefix]);
      migrated.contextCatalog.update([customHistory]);
    } finally { migrated.close(); }

    const reopened = openSqliteStorage(path);
    try {
      assert.deepEqual(reopened.contextCatalog.initialize([history, prefix, clock]),
        version === 5 ? [customHistory, initialSystemPrompt, clock, prefix] : [customHistory, initialSystemPrompt, customClock, prefix]);
    } finally { reopened.close(); }

    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
      assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='legacy_context_items'").get(), undefined);
      if (version >= 6) assert.equal(db.prepare("SELECT display_name FROM context_items WHERE id = ?").get(retired.id)?.display_name, retired.displayName);
    } finally { db.close(); }
  });
}

test("updating a batch of context items rolls back earlier rows if any item is missing", t => {
  const storage = openSqliteStorage(":memory:");
  t.after(() => storage.close());
  const first = { id: "rule.first", kind: "system-prompt", content: "Original", configType: "boolean", displayName: "First", sortOrder: 0 } as const;
  const second = { ...first, id: "rule.second", displayName: "Second", sortOrder: 10 };
  const store = storage.contextCatalog;
  store.insertPrompt(first);
  store.insertPrompt(second);
  assert.throws(() => store.update([{ ...first, sortOrder: 2 }, { ...second, id: "rule.missing", sortOrder: 1 }]), /does not exist/);
  assert.deepEqual(store.initialize([]), [initialSystemPrompt, first, second]);
});

test("unsupported old databases are rejected without modification", async t => {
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

test("both chat stores retain raw user messages and replay only permanent prefix data", async t => {
  const path = await databasePath(t);
  const storage = openSqliteStorage(path);
  const text = "原\u0000文";
  const timePart = { ruleId: "rule.message-time", position: 0, data: { timestamp: "2026-11-28T00:00:00.000Z" } };
  const prefix = {
    temporary: [{ ruleId: "rule.temporary", position: 1, data: { temporaryMarker: true } }],
    permanent: [timePart],
  };
  const replay = `【系统注入】\n{"timestamp":"2026-11-28T00:00:00.000Z"}\n\n【输入内容】\n${text}`;
  try {
    const conversationId = storage.chat.createConversation().id;
    const runFields = { providerId: "mock", model: "mock", status: "running" as const, turns: 0, createdAt: 1, updatedAt: 1, content: [] };
    const input = { requestId: randomUUID(), text };
    assert.throws(() => storage.chat.startRun({ ...runFields, conversationId, requestId: input.requestId }, input, {
      ...prefix, permanent: [{ ...timePart, position: -1 }],
    }), { name: "ZodError" });
    assert.equal(storage.chat.runStatus(conversationId), "idle");

    const session = storage.chat.startRun({ ...runFields, conversationId, requestId: input.requestId }, input, prefix);
    const persistent = storage.persistentChat.startRun({ ...runFields, requestId: randomUUID() }, text, prefix);
    const completed = { status: "completed" as const, finishedAt: 2, updatedAt: 2 };
    storage.chat.finishRun({ ...session, ...completed });
    storage.persistentChat.finishRun({ ...persistent, ...completed });
    const sessionMessage = storage.chat.conversation(conversationId)?.messages.find(message => message.role === "user");
    assert.equal(sessionMessage?.text, text);
    assert.deepEqual(sessionMessage?.userPrefix, prefix);
    const sessionRetry = storage.chat.findRequest(conversationId, input.requestId);
    assert.equal(sessionRetry?.input.text, text);
    assert.deepEqual(sessionRetry?.userPrefix, prefix);
    const persistentMessage = storage.persistentChat.entries()[0];
    assert.equal(persistentMessage?.text, text);
    assert.deepEqual(persistentMessage?.userPrefix, prefix);
    assert.deepEqual(storage.chat.history(conversationId), [{ role: "user", content: replay }]);
    assert.deepEqual(storage.persistentChat.history(), [{ role: "user", content: replay }]);

    const off = { requestId: randomUUID(), text: "关闭前缀" };
    const sessionWithoutPrefix = storage.chat.startRun({ ...runFields, conversationId, requestId: off.requestId }, off, {
      temporary: [], permanent: [],
    });
    const persistentWithoutPrefix = storage.persistentChat.startRun({ ...runFields, requestId: randomUUID() }, off.text);
    storage.chat.finishRun({ ...sessionWithoutPrefix, ...completed });
    storage.persistentChat.finishRun({ ...persistentWithoutPrefix, ...completed });
    const expected = [{ role: "user", content: replay }, { role: "user", content: off.text }];
    assert.deepEqual(storage.chat.history(conversationId), expected);
    assert.deepEqual(storage.persistentChat.history(), expected);
  } finally { storage.close(); }

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    for (const table of ["session_chat_events", "persistent_chat_events"]) {
      const rows = db.prepare(`SELECT payload_json FROM ${table} WHERE kind='user_message' ORDER BY id`).all();
      assert.equal(rows.length, 2);
      const payload = rows[0]?.payload_json;
      assert.ok(typeof payload === "string");
      assert.deepEqual(JSON.parse(payload), prefix);
      assert.equal(rows[1]?.payload_json, null);
    }
  } finally { db.close(); }
});

test("v10 scheduled inputs keep their original source and prefix history after upgrade", async t => {
  const path = await databasePath(t);
  const source = {
    planId: randomUUID(), runId: randomUUID(), planName: "复盘", scheduledAt: 8_640_000_000_000_000, retryOfRunId: null,
  };
  const retrySource = {
    ...source, runId: randomUUID(), scheduledAt: Date.parse("2026-11-28T00:00:00.000Z"), retryOfRunId: source.runId,
  };
  const runFields = { providerId: "mock", model: "mock", status: "running" as const, turns: 0, createdAt: 1, updatedAt: 1, content: [] };
  const completed = { status: "completed" as const, finishedAt: 2, updatedAt: 2 };
  const temporary = { ruleId: "rule.temporary", position: 1, data: { temporaryMarker: true } };
  const permanent = { ruleId: "rule.message-time", position: 0, data: { timestamp: "2026-11-28T00:01:00.000Z" } };
  const initial = openSqliteStorage(path);
  let sessionId: string;
  try {
    sessionId = initial.chat.createConversation().id;
    const session = initial.chat.startRun({
      ...runFields, conversationId: sessionId, requestId: source.runId, scheduledTask: source,
    }, { requestId: source.runId, text: "普通输入" });
    const persistent = initial.persistentChat.startRun({
      ...runFields, requestId: retrySource.runId, scheduledTask: retrySource,
    }, "常驻输入", { temporary: [temporary], permanent: [permanent] });
    initial.chat.finishRun({ ...session, ...completed });
    initial.persistentChat.finishRun({ ...persistent, ...completed });
  } finally { initial.close(); }

  const tables = ["session_chat_events", "persistent_chat_events"] as const;
  const legacy = new DatabaseSync(path);
  const previousMetadata = tables.map(table => legacy.prepare(`SELECT extra_json FROM ${table}`).get()?.extra_json);
  try {
    assert.equal(legacy.prepare("SELECT payload_json FROM session_chat_events").get()?.payload_json, null);
    legacy.exec("ALTER TABLE context_items DROP COLUMN content; PRAGMA user_version=10");
  } finally { legacy.close(); }

  const ordinaryData = { scheduledTask: { planName: "复盘", scheduledAt: "+275760-09-13T00:00:00.000Z", retry: false } };
  const retryData = { scheduledTask: { planName: "复盘", scheduledAt: "2026-11-28T00:00:00.000Z", retry: true } };
  const expectedOrdinaryHistory = [{ role: "user", content: `【系统注入】\n${JSON.stringify(ordinaryData)}\n\n【输入内容】\n普通输入` }];
  const expectedPersistentHistory = [{
    role: "user", content: `【系统注入】\n${JSON.stringify({ ...retryData, ...permanent.data })}\n\n【输入内容】\n常驻输入`,
  }];
  // Opening twice also checks that a completed migration never prepends another source part.
  for (let attempt = 0; attempt < 2; attempt++) {
    const upgraded = openSqliteStorage(path);
    try {
      assert.deepEqual(upgraded.chat.history(sessionId), expectedOrdinaryHistory);
      assert.deepEqual(upgraded.persistentChat.history(), expectedPersistentHistory);
      assert.deepEqual(upgraded.chat.findRequest(sessionId, source.runId)?.run.scheduledTask, source);
      assert.deepEqual(upgraded.persistentChat.findRequest(retrySource.runId)?.run.scheduledTask, retrySource);
    } finally { upgraded.close(); }
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
    assert.deepEqual(tables.map(table => db.prepare(`SELECT extra_json FROM ${table}`).get()?.extra_json), previousMetadata);
    const payloads = tables.map(table => {
      const payload = db.prepare(`SELECT payload_json FROM ${table}`).get()?.payload_json;
      assert.ok(typeof payload === "string");
      return JSON.parse(payload);
    });
    assert.deepEqual(payloads, [
      { temporary: [], permanent: [{ ruleId: "rule.input-source", position: 0, data: ordinaryData }] },
      { temporary: [{ ...temporary, position: 2 }], permanent: [
        { ruleId: "rule.input-source", position: 0, data: retryData }, { ...permanent, position: 1 },
      ] },
    ]);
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
