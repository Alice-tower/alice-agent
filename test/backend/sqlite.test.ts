import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { RunSchema, type RunSnapshot } from "../../src/api/contracts.ts";
import { SqliteChatStore } from "../../src/storage/index.ts";

async function databasePath(t: TestContext) {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/sqlite-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return resolve(directory, "chat.sqlite");
}

test("fresh databases store assistant content once and keep only current tables", async t => {
  const path = await databasePath(t);
  const store = new SqliteChatStore(path);
  try {
    const conversation = store.createConversation();
    const run: RunSnapshot = {
      id: randomUUID(), conversationId: conversation.id, requestId: randomUUID(), providerId: "mock", model: "mock",
      status: "completed", turns: 1, createdAt: 1, updatedAt: 2, messageCreatedAt: 2, finishedAt: 3,
      content: [{ type: "reasoning", turn: 1, index: 0, text: "checking" }, { type: "text", turn: 1, index: 1, text: "answer" }],
    };
    store.startRun(run, { requestId: run.requestId, text: "question" });
    store.startAssistantMessage(run, 2);
    store.finishRun(run);
    const messages = store.conversation(conversation.id)?.messages;
    assert.equal(messages?.[0]?.role, "user");
    assert.equal(messages?.[1]?.role, "assistant");
    assert.equal(Object.hasOwn(messages?.[1] ?? {}, "text"), false);
  } finally { store.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name), ["conversations", "messages", "runs"]);
    assert.deepEqual(db.prepare("SELECT text FROM messages ORDER BY created_at").all().map(row => row.text), ["question", null]);
    const run = RunSchema.parse(JSON.parse(String(db.prepare("SELECT snapshot_json FROM runs").get()?.snapshot_json)));
    assert.deepEqual(run.content.map(part => part.type), ["reasoning", "text"]);
    for (const obsolete of ["text", "reasoning", "tools"]) assert.equal(Object.hasOwn(run, obsolete), false);
  } finally { db.close(); }
});

test("old databases are rejected without migration or automatic deletion", async t => {
  const path = await databasePath(t);
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE old_records(value TEXT); INSERT INTO old_records VALUES('preserved'); PRAGMA user_version=1;");
  old.close();
  assert.throws(() => new SqliteChatStore(path), /Unsupported database version/);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 1);
    assert.equal(db.prepare("SELECT value FROM old_records").get()?.value, "preserved");
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ["old_records"]);
  } finally { db.close(); }
});
