import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ConversationSchema, RunIdSchema, RunSchema, type ChatMessage, type Conversation, type SubmitMessage } from "../api/contracts.ts";
import type { ImageInfo, UserMessagePrefix } from "../api/contracts.ts";
import type { AssistantEvent, ModelRequestRecord, ToolInvocationUpdate } from "../run-execution/index.ts";
import type { ToolInvocation } from "../runtime/index.ts";
import { inputPreview } from "./chat-input.ts";
import { SqliteChatEvents } from "./chat-events.ts";
import type { ChatStore, RunRecord } from "./contracts.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";

const newTitle = "新对话";
const conversationFields = "session_id AS id, CAST(title AS BLOB) AS title, created_at AS createdAt, updated_at AS updatedAt";
const StoredConversationSchema = ConversationSchema.extend({ title: SqliteTextSchema });

export class SqliteChatStore implements ChatStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  #events(sessionId: string) {
    return new SqliteChatEvents(this.#db, sessionId);
  }

  createConversation(): Conversation {
    const now = Date.now();
    const conversation = { id: randomUUID(), title: newTitle, createdAt: now, updatedAt: now };
    this.#db.prepare(`
      INSERT INTO session_chat_state(session_id, title, created_at, updated_at, run_status) VALUES (?, ?, ?, ?, 'idle')
    `).run(conversation.id, conversation.title, now, now);
    return conversation;
  }

  listConversations(): Conversation[] {
    return this.#db.prepare(`SELECT ${conversationFields} FROM session_chat_state ORDER BY updated_at DESC, session_id`)
      .all().map(row => StoredConversationSchema.parse(row));
  }

  conversation(id: string) {
    const row = this.#db.prepare(`SELECT ${conversationFields} FROM session_chat_state WHERE session_id=?`).get(id);
    if (!row) return undefined;
    const messages: ChatMessage[] = [];
    const runs = this.#events(id).entries().map(({ run, ...input }) => {
      messages.push({ id: run.id, runId: run.id, role: "user", ...input, createdAt: run.createdAt });
      const assistantAt = run.messageCreatedAt ?? run.finishedAt;
      if (assistantAt !== undefined) {
        messages.push({ id: `assistant:${run.id}`, runId: run.id, role: "assistant", createdAt: assistantAt });
      }
      return RunSchema.parse({ ...run, conversationId: id });
    });
    messages.sort((a, b) => a.createdAt - b.createdAt);
    return { conversation: StoredConversationSchema.parse(row), messages, runs };
  }

  history(id: string) {
    return this.#events(id).history();
  }

  contextHistory(id: string) { return this.#events(id).contextHistory(); }

  latestInputAt(id: string) {
    return this.#events(id).latestInputAt();
  }

  latestRequestUsage(id: string) { return this.#events(id).latestRequestUsage(); }
  requestRecords(id: string) { return this.#events(id).requestRecords(); }
  requestRecord(id: string, recordId: string) { return this.#events(id).requestRecord(recordId); }
  saveModelRequest(run: RunRecord, record: ModelRequestRecord) { return this.#events(run.conversationId).saveModelRequest(run, record); }

  runStatus(id: string) {
    return this.#events(id).runStatus();
  }

  run(id: string): RunRecord | undefined {
    if (!RunIdSchema.safeParse(id).success) return undefined;
    const row = this.#db.prepare("SELECT session_id FROM session_chat_events WHERE id=? AND id=run_id").get(Number(id));
    if (typeof row?.session_id !== "string") return undefined;
    const run = this.#events(row.session_id).run(id);
    return run && { ...run, conversationId: row.session_id };
  }

  findRequest(conversationId: string, requestId: string) {
    const existing = this.#events(conversationId).findRequest(requestId);
    if (!existing) return undefined;
    const { run, text, ...details } = existing;
    return { run: { ...run, conversationId }, input: { requestId, text, ...(details.images && { imageIds: details.images.map(image => image.id) }) }, ...details };
  }

  startRun(run: Omit<RunRecord, "id">, input: SubmitMessage, prefix?: UserMessagePrefix, images?: ImageInfo[]): RunRecord {
    const { conversationId } = run;
    const started = this.#events(conversationId).startRun(run, input.text, prefix, images, () => {
      this.#db.prepare("UPDATE session_chat_state SET title=? WHERE session_id=? AND title=?")
        .run(inputPreview(input.text, 40), conversationId, newTitle);
    });
    return { ...started, conversationId };
  }

  markCancelling(run: RunRecord): void {
    this.#events(run.conversationId).markCancelling(run);
  }

  updateRun(run: RunRecord, toolUpdate?: ToolInvocationUpdate, event?: AssistantEvent): void {
    this.#events(run.conversationId).updateRun(run, toolUpdate, event);
  }

  registerTool(run: RunRecord, call: ToolInvocation, registeredAt: number): void {
    this.#events(run.conversationId).registerTool(run, call, registeredAt);
  }

  finishRun(run: RunRecord): RunRecord {
    const { conversationId } = run;
    return { ...this.#events(conversationId).finishRun(run), conversationId };
  }

  interruptRunning(): void {
    const sessions = this.#db.prepare("SELECT session_id FROM session_chat_state WHERE active_run_id IS NOT NULL").all();
    for (const row of sessions) {
      if (typeof row.session_id !== "string") throw new Error("Active chat has an invalid session ID.");
      this.#events(row.session_id).interruptRunning();
    }
  }
}
