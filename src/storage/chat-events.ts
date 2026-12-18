import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { ExecutionSnapshotSchema, isRunActive, RunIdSchema, RunStatusSchema } from "../api/contracts.ts";
import type { ImageInfo, RunUsage, UserMessagePrefix } from "../api/contracts.ts";
import { decodeToolResult, encodeToolImage, historyToolResult } from "./chat-tool-result.ts";
import { decodeInput, encodeInput, historyInput, inputPreview } from "./chat-input.ts";
import type { ContextHistory } from "../context/index.ts";
import { ProviderMessageSchema, type AssistantMessage, type ProviderMessage } from "../provider/index.ts";
import { markRunInterrupted, PendingRunContentSchema, type AssistantEvent, type ExecutionRecord, type ModelRequestRecord, type ToolInvocationUpdate } from "../run-execution/index.ts";
import type { ToolInvocation } from "../runtime/index.ts";
import { SqliteModelRequests } from "./model-requests.ts";
import { SqliteTextSchema } from "./sqlite-text.ts";
import { writeTransaction } from "./transaction.ts";

const RecordSchema = ExecutionSnapshotSchema.extend({ pendingContent: PendingRunContentSchema.optional() });
const RunMetadataSchema = ExecutionSnapshotSchema.pick({
  providerId: true, model: true, policy: true, turns: true, activity: true,
  error: true, messageCreatedAt: true, firstOutputAt: true, scheduledTask: true,
}).extend({
  outcome: RunStatusSchema.exclude(["running", "cancelling"]).optional(),
  pendingContent: PendingRunContentSchema.optional(),
});
const StateSchema = z.object({
  run_status: z.enum(["idle", "running", "cancelling"]),
  active_run_id: z.number().int().positive().nullable(),
});
const EventSchema = z.object({
  id: z.number().int().positive(),
  run_id: z.number().int().positive().nullable(),
  ref_event_id: z.number().int().positive().nullable(),
  request_id: z.string().nullable(),
  kind: z.enum(["user_message", "assistant_text", "assistant_reasoning", "tool_call", "tool_result"]),
  turn: z.number().int().positive().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  started_at: z.number().nullable(),
  finished_at: z.number().nullable(),
  tool_name: z.string().nullable(),
  text: SqliteTextSchema.nullable(),
  payload_json: z.string().nullable(),
  extra_json: z.string().nullable(),
});
const eventFields = Object.keys(EventSchema.shape)
  .map(name => name === "text" ? "CAST(event.text AS BLOB) AS text" : `event.${name}`).join(", ");
const OriginSchema = z.object({ providerId: z.string(), model: z.string(), signatureScope: z.string().optional() });
const PartMetadataSchema = z.object({
  index: z.number().int().nonnegative(),
  signature: z.string().optional(),
  origin: OriginSchema.optional(),
  incomplete: z.literal(true).optional(),
  empty: z.literal(true).optional(),
});
const ToolMetadataSchema = z.object({
  providerCallId: z.string(),
  signature: z.string().optional(),
  origin: OriginSchema.optional(),
  registeredAt: z.number().optional(),
  outcome: z.enum(["completed", "failed", "unknown", "skipped"]).optional(),
  skipped: z.literal(true).optional(),
});
const ToolRowSchema = EventSchema.pick({ id: true, extra_json: true, started_at: true, finished_at: true });
const ArgumentsSchema = z.record(z.string(), z.json());
type EventRow = z.infer<typeof EventSchema>;
type State = z.infer<typeof StateSchema>;
type RunContent = ExecutionRecord["content"][number];

function decode(row: Pick<EventRow, "extra_json">): unknown {
  return row.extra_json === null ? {} : JSON.parse(row.extra_json);
}

function metadata(run: Omit<ExecutionRecord, "id">) {
  const { providerId, model, policy, turns, activity, error, messageCreatedAt, firstOutputAt, pendingContent, scheduledTask } = run;
  return { providerId, model, policy, turns, activity, error, messageCreatedAt, firstOutputAt, pendingContent, scheduledTask };
}

function groupRuns(rows: EventRow[]) {
  const groups = new Map<number, EventRow[]>();
  for (const row of rows) {
    if (row.run_id === null) continue;
    const group = groups.get(row.run_id);
    if (group) group.push(row);
    else groups.set(row.run_id, [row]);
  }
  return groups.values();
}

function toolResults(rows: EventRow[]) {
  const results = new Map<number, EventRow>();
  for (const row of rows) {
    if (row.kind === "tool_result" && row.ref_event_id !== null) results.set(row.ref_event_id, row);
  }
  return results;
}

function runFromEvents(rows: EventRow[], state: State | undefined): ExecutionRecord {
  const root = rows[0];
  if (!root || root.kind !== "user_message" || root.id !== root.run_id) throw new Error("Chat run has no trigger.");
  const { outcome, ...extra } = RunMetadataSchema.parse(decode(root));
  const status = state?.active_run_id === root.id ? state.run_status : outcome;
  const results = toolResults(rows);
  const blocks: { turn: number; index: number; content: RunContent }[] = [];
  for (const row of rows) {
    if (row.kind === "assistant_text" || row.kind === "assistant_reasoning") {
      const { index, incomplete, empty } = PartMetadataSchema.parse(decode(row));
      if (empty) continue;
      const turn = z.number().int().positive().parse(row.turn);
      blocks.push({ turn, index, content: {
        type: row.kind === "assistant_text" ? "text" : "reasoning",
        turn, index, text: z.string().parse(row.text),
        ...(incomplete && { incomplete }),
      } });
    } else if (row.kind === "tool_call") {
      const tool = ToolMetadataSchema.parse(decode(row));
      const hasRegistrationOutcome = tool.registeredAt !== undefined && tool.outcome !== undefined;
      const hasBlockedAttempt = tool.skipped && (outcome === undefined || row.finished_at !== null);
      if (row.started_at === null && !hasRegistrationOutcome && !hasBlockedAttempt) continue;
      const result = results.get(row.id);
      blocks.push({ turn: z.number().int().positive().parse(row.turn), index: Number.MAX_SAFE_INTEGER, content: {
        type: "tool", callId: tool.providerCallId, name: z.string().parse(row.tool_name),
        status: tool.outcome ?? "running", arguments: z.string().parse(row.payload_json),
        ...(tool.registeredAt !== undefined && { registeredAt: tool.registeredAt }),
        ...(row.started_at !== null && { startedAt: row.started_at }),
        ...(result && decodeToolResult(result)),
        ...(row.finished_at !== null && { finishedAt: row.finished_at }),
      } });
    }
  }
  // Draft fragments can be written at finalization, after tool rows from their round.
  blocks.sort((a, b) => a.turn - b.turn || a.index - b.index);
  return RecordSchema.parse({
    ...extra, id: String(root.id), requestId: root.request_id, status, content: blocks.map(block => block.content),
    createdAt: root.created_at, updatedAt: root.updated_at, finishedAt: root.finished_at ?? undefined,
  });
}

function historyFromEvents(rows: EventRow[], history: ContextHistory): ProviderMessage[] {
  const attachments = new Map<ProviderMessage, { images: ImageInfo[]; text: string }>();
  const messages: ProviderMessage[] = [];
  const turns = new Map<number, { message: AssistantMessage; results: ProviderMessage[] }>();
  const results = toolResults(rows);
  for (const row of rows) {
    if (row.kind === "user_message") {
      const text = z.string().parse(row.text);
      const { content, attachment } = historyInput(text, row.payload_json);
      const message = { role: "user" as const, content };
      messages.push(message);
      if (attachment) attachments.set(message, attachment);
      continue;
    }
    if (row.kind === "tool_result") continue;
    const number = z.number().int().positive().parse(row.turn);
    const part = row.kind === "tool_call" ? ToolMetadataSchema.parse(decode(row)) : PartMetadataSchema.parse(decode(row));
    let turn = turns.get(number);
    if (!turn) {
      turn = { message: { role: "assistant", content: [], ...(part.origin && { origin: part.origin }) }, results: [] };
      turns.set(number, turn);
    }
    if ("providerCallId" in part) {
      const result = results.get(row.id);
      if (!result) throw new Error("Completed chat tool call has no result.");
      const id = part.providerCallId;
      const name = z.string().parse(row.tool_name);
      turn.message.content.push({
        type: "tool-call", id, name, arguments: ArgumentsSchema.parse(JSON.parse(String(row.payload_json))),
        ...(part.signature !== undefined && { signature: part.signature }),
      });
      const { content, attachment } = historyToolResult(result);
      const message = { role: "tool" as const, toolCallId: id, name, content, isError: part.outcome === "failed" };
      turn.results.push(message);
      if (attachment) attachments.set(message, attachment);
    } else if (!part.empty && !part.incomplete) {
      turn.message.content.push({
        type: row.kind === "assistant_text" ? "text" : "reasoning",
        text: z.string().parse(row.text), ...(part.signature !== undefined && { signature: part.signature }),
      });
    }
  }
  for (const turn of turns.values()) messages.push(turn.message, ...turn.results);
  for (const [index, message] of messages.entries()) {
    const attachment = attachments.get(message);
    if (attachment) (history.attachments ??= []).push({
      ...attachment, messageIndex: history.messages.length + index, runIndex: history.runs.length,
    });
  }
  return messages;
}

export class SqliteChatEvents {
  readonly #db: DatabaseSync;
  readonly #eventTable: "session_chat_events" | "persistent_chat_events";
  readonly #stateTable: "session_chat_state" | "persistent_chat_state";
  readonly #stateKey: "session_id" | "id";
  readonly #stateId: string | number;
  readonly #sessionParameters: string[];
  readonly #modelRequests: SqliteModelRequests;

  constructor(db: DatabaseSync, sessionId?: string) {
    this.#db = db;
    const persistent = sessionId === undefined;
    this.#eventTable = persistent ? "persistent_chat_events" : "session_chat_events";
    this.#stateTable = persistent ? "persistent_chat_state" : "session_chat_state";
    this.#stateKey = persistent ? "id" : "session_id";
    this.#stateId = sessionId ?? 1;
    this.#sessionParameters = persistent ? [] : [sessionId];
    this.#modelRequests = new SqliteModelRequests(db, sessionId);
  }

  #sessionFilter(prefix: "" | "event." = "") {
    return this.#sessionParameters.length ? ` AND ${prefix}session_id=?` : "";
  }

  #prepareInsert(columns: string, values: string) {
    const scoped = this.#sessionParameters.length > 0;
    const statement = this.#db.prepare(`
      INSERT INTO ${this.#eventTable}(${scoped ? "session_id, " : ""}${columns})
      VALUES (${scoped ? "?, " : ""}${values})
    `);
    return (...parameters: SQLInputValue[]) => statement.run(...this.#sessionParameters, ...parameters);
  }

  #state() {
    const row = this.#db.prepare(`SELECT run_status, active_run_id FROM ${this.#stateTable} WHERE ${this.#stateKey}=?`).get(this.#stateId);
    return row && StateSchema.parse(row);
  }

  #runEvents(id: number) {
    return this.#db.prepare(`SELECT ${eventFields} FROM ${this.#eventTable} AS event WHERE run_id=?${this.#sessionFilter()} ORDER BY id`)
      .all(id, ...this.#sessionParameters).map(row => EventSchema.parse(row));
  }

  #readRun(rows: EventRow[], state: State | undefined, usages?: ReadonlyMap<string, RunUsage>) {
    const run = runFromEvents(rows, state);
    if (!isRunActive(run.status)) {
      const usage = (usages ?? this.#modelRequests.usageByRun(run.id)).get(run.id);
      if (usage) run.usage = usage;
    }
    return run;
  }

  #entry(rows: EventRow[], state: State | undefined, usages?: ReadonlyMap<string, RunUsage>) {
    const run = this.#readRun(rows, state, usages);
    const input = rows[0];
    return { run, text: z.string().parse(input?.text), ...decodeInput(input?.payload_json ?? null) };
  }

  entries() {
    const state = this.#state();
    const rows = this.#db.prepare(`SELECT ${eventFields} FROM ${this.#eventTable} AS event WHERE run_id IS NOT NULL${this.#sessionFilter()} ORDER BY id`)
      .all(...this.#sessionParameters).map(row => EventSchema.parse(row));
    const usages = this.#modelRequests.usageByRun();
    return [...groupRuns(rows)].map(group => this.#entry(group, state, usages));
  }

  history(): ProviderMessage[] { return this.contextHistory().messages; }

  contextHistory(): ContextHistory {
    const rows = this.#db.prepare(`
      SELECT ${eventFields} FROM ${this.#eventTable} AS event
      JOIN ${this.#eventTable} AS trigger ON trigger.id = event.run_id
      WHERE json_extract(trigger.extra_json, '$.outcome') = 'completed'${this.#sessionFilter("event.")}
      ORDER BY event.id
    `).all(...this.#sessionParameters).map(row => EventSchema.parse(row));
    const history: ContextHistory = { messages: [], runs: [] };
    for (const group of groupRuns(rows)) {
      const input = group[0];
      if (!input || input.kind !== "user_message" || input.id !== input.run_id) throw new Error("Chat history has no task input.");
      const messages = historyFromEvents(group, history);
      history.messages.push(...messages.map(message => ProviderMessageSchema.parse(message)));
      history.runs.push({ runId: String(input.id), inputPreview: inputPreview(z.string().parse(input.text), 120), messageCount: messages.length });
    }
    return history;
  }

  latestInputAt(): number | undefined {
    const row = this.#db.prepare(`
      SELECT created_at FROM ${this.#eventTable}
      WHERE direction='input' AND id=run_id${this.#sessionFilter()}
      ORDER BY id DESC LIMIT 1
    `).get(...this.#sessionParameters);
    return row && z.number().int().parse(row.created_at);
  }

  latestRequestUsage() { return this.#modelRequests.latestUsage(); }
  requestRecords() { return this.#modelRequests.list(); }
  requestRecord(id: string) { return this.#modelRequests.detail(id); }
  saveModelRequest(run: ExecutionRecord, record: ModelRequestRecord) { return this.#modelRequests.save(run.id, record); }

  run(id: string): ExecutionRecord | undefined {
    if (!RunIdSchema.safeParse(id).success) return undefined;
    const rows = this.#runEvents(Number(id));
    return rows.length ? this.#readRun(rows, this.#state()) : undefined;
  }

  runStatus() {
    return this.#state()?.run_status;
  }

  activeRun(): ExecutionRecord | undefined {
    const state = this.#state();
    return !state || state.active_run_id === null ? undefined : runFromEvents(this.#runEvents(state.active_run_id), state);
  }

  interruptRunning(): void {
    const run = this.activeRun();
    if (!run) return;
    markRunInterrupted(run);
    this.finishRun(run);
  }

  findRequest(requestId: string) {
    const root = this.#db.prepare(`SELECT id FROM ${this.#eventTable} WHERE request_id=? AND id=run_id${this.#sessionFilter()}`)
      .get(requestId, ...this.#sessionParameters);
    return root && this.#entry(this.#runEvents(Number(root.id)), this.#state());
  }

  startRun(run: Omit<ExecutionRecord, "id">, text: string, prefix?: UserMessagePrefix, images?: ImageInfo[], registerStart?: () => void): ExecutionRecord {
    const payload = encodeInput(prefix, images);
    let id = 0;
    writeTransaction(this.#db, () => {
      const inserted = this.#prepareInsert("request_id, direction, kind, created_at, updated_at, text, payload_json, extra_json",
        "?, 'input', 'user_message', ?, ?, ?, ?, ?")(run.requestId, run.createdAt, run.updatedAt, text, payload, JSON.stringify(metadata(run)));
      id = z.number().int().positive().parse(Number(inserted.lastInsertRowid));
      this.#db.prepare(`UPDATE ${this.#eventTable} SET run_id=id WHERE id=?`).run(id);
      const { changes } = this.#db.prepare(`
        UPDATE ${this.#stateTable} SET run_status='running', active_run_id=?, updated_at=?
        WHERE ${this.#stateKey}=? AND run_status='idle'
      `).run(id, run.updatedAt, this.#stateId);
      if (changes !== 1) throw new Error("Chat has no idle state.");
      registerStart?.();
    });
    return { ...run, id: String(id) };
  }

  markCancelling(run: ExecutionRecord): void {
    writeTransaction(this.#db, () => {
      const { changes } = this.#db.prepare(`
        UPDATE ${this.#stateTable} SET run_status='cancelling', updated_at=?
        WHERE ${this.#stateKey}=? AND active_run_id=? AND run_status='running'
      `).run(run.updatedAt, this.#stateId, Number(run.id));
      if (changes !== 1) throw new Error("Chat has no running task to cancel.");
      this.#updateTrigger(run);
    });
  }

  #updateTrigger(run: ExecutionRecord): void {
    this.#db.prepare(`UPDATE ${this.#eventTable} SET updated_at=?, extra_json=? WHERE id=?${this.#sessionFilter()}`)
      .run(run.updatedAt, JSON.stringify(metadata(run)), Number(run.id), ...this.#sessionParameters);
  }

  #appendAssistant(run: ExecutionRecord, message: AssistantEvent): void {
    const insert = this.#prepareInsert("run_id, direction, kind, turn, created_at, updated_at, tool_name, text, payload_json, extra_json",
      "?, 'output', ?, ?, ?, ?, ?, ?, ?, ?");
    const { content, origin } = message.message;
    const now = Date.now();
    if (!content.length) {
      insert(Number(run.id), "assistant_text", message.turn, now, now, null, "", null, JSON.stringify({ index: 0, origin, empty: true }));
    }
    for (const [index, part] of content.entries()) {
      if (part.type === "tool-call") {
        insert(Number(run.id), "tool_call", message.turn, now, now, part.name, null,
          JSON.stringify(part.arguments), JSON.stringify({ providerCallId: part.id, signature: part.signature, origin }));
      } else {
        insert(Number(run.id), part.type === "text" ? "assistant_text" : "assistant_reasoning", message.turn, now, now, null, part.text, null,
          JSON.stringify({ index, signature: part.signature, origin }));
      }
    }
  }

  #toolCall(runId: number, turn: number, callId: string, name: string) {
    const rows = this.#db.prepare(`
      SELECT id, extra_json, started_at, finished_at FROM ${this.#eventTable}
      WHERE run_id=? AND kind='tool_call' AND turn=? AND tool_name=?
        AND json_extract(extra_json, '$.providerCallId')=?${this.#sessionFilter()}
      LIMIT 2
    `).all(runId, turn, name, callId, ...this.#sessionParameters);
    if (rows.length > 1) throw new Error("Chat tool call is ambiguous.");
    if (!rows[0]) return undefined;
    const row = ToolRowSchema.parse(rows[0]);
    return { ...row, tool: ToolMetadataSchema.parse(decode(row)) };
  }

  registerTool(run: ExecutionRecord, call: ToolInvocation, registeredAt: number): void {
    writeTransaction(this.#db, () => {
      const runId = Number(run.id);
      const state = this.#state();
      if (state?.run_status !== "running" || state.active_run_id !== runId) throw new Error("Chat task is no longer running.");
      const proposal = this.#toolCall(runId, call.turn, call.toolCallId, call.name);
      if (!proposal || proposal.tool.registeredAt !== undefined || proposal.tool.skipped || proposal.tool.outcome !== undefined ||
          proposal.started_at !== null || proposal.finished_at !== null) {
        throw new Error("Chat tool call has no pending proposal to register.");
      }
      const registration = this.#db.prepare(`
        UPDATE ${this.#eventTable} SET updated_at=?, extra_json=json_set(extra_json, '$.registeredAt', ?) WHERE id=?
      `).run(registeredAt, registeredAt, proposal.id);
      if (registration.changes !== 1) throw new Error("Chat tool call was not registered.");
    });
  }

  #updateTool(run: ExecutionRecord, update: ToolInvocationUpdate): void {
    const runId = Number(run.id);
    if (update.type === "started") {
      const { turn, tool, skipped } = update;
      const call = this.#toolCall(runId, turn, tool.callId, tool.name);
      if (!skipped && (!call || call.tool.registeredAt === undefined || call.tool.registeredAt !== tool.registeredAt || tool.startedAt === undefined)) {
        throw new Error("Chat tool execution does not match a committed registration.");
      }
      const updatedAt = tool.startedAt ?? run.updatedAt;
      const startedAt = skipped ? null : updatedAt;
      if (call) {
        if (call.started_at !== null || call.finished_at !== null || call.tool.skipped || call.tool.outcome !== undefined) {
          throw new Error("Chat tool call has already started or finished.");
        }
        this.#db.prepare(`
          UPDATE ${this.#eventTable} SET started_at=?, updated_at=?, extra_json=json_patch(extra_json, ?) WHERE id=?
        `).run(startedAt, updatedAt, JSON.stringify({ skipped }), call.id);
      } else {
        // The runtime can report a rejected call from truncated output.
        const insert = this.#prepareInsert("run_id, direction, kind, turn, created_at, updated_at, started_at, tool_name, payload_json, extra_json",
          "?, 'output', 'tool_call', ?, ?, ?, ?, ?, ?, ?");
        insert(runId, turn, updatedAt, updatedAt, startedAt, tool.name, tool.arguments, JSON.stringify({ providerCallId: tool.callId, skipped }));
      }
      return;
    }
    const call = this.#toolCall(runId, update.turn, update.callId, update.name);
    if (!call || call.finished_at !== null || call.tool.outcome !== undefined) {
      throw new Error("Chat tool call has no pending outcome.");
    }
    if (update.type === "skipped") {
      if (call.tool.registeredAt === undefined || call.started_at !== null || call.tool.skipped) {
        throw new Error("Chat tool call has no registration to skip.");
      }
    } else {
      if (call.started_at === null && !call.tool.skipped) throw new Error("Chat tool call has no execution to finish.");
      const insert = this.#prepareInsert("run_id, ref_event_id, direction, kind, turn, created_at, updated_at, text, payload_json",
        "?, ?, 'input', 'tool_result', ?, ?, ?, ?, ?");
      insert(runId, call.id, update.turn, update.finishedAt, update.finishedAt, update.output, encodeToolImage(update.image));
    }
    const outcome = update.type === "skipped" ? "skipped" : update.status;
    this.#db.prepare(`
      UPDATE ${this.#eventTable} SET finished_at=?, updated_at=?, extra_json=json_set(extra_json, '$.outcome', ?) WHERE id=?
    `).run(update.finishedAt, update.finishedAt, outcome, call.id);
  }

  updateRun(run: ExecutionRecord, toolUpdate?: ToolInvocationUpdate, message?: AssistantEvent): void {
    if (!toolUpdate && (!message || message.incomplete)) {
      this.#updateTrigger(run);
      return;
    }
    writeTransaction(this.#db, () => {
      if (message && !message.incomplete) this.#appendAssistant(run, message);
      if (toolUpdate) this.#updateTool(run, toolUpdate);
      this.#updateTrigger(run);
    });
  }

  finishRun(run: ExecutionRecord): ExecutionRecord {
    const id = Number(run.id);
    const finishedAt = z.number().parse(run.finishedAt);
    return writeTransaction(this.#db, () => {
      if (run.status === "completed") {
        const unresolved = this.#db.prepare(`
          SELECT 1 FROM ${this.#eventTable}
          WHERE run_id=? AND kind='tool_call'${this.#sessionFilter()}
            AND (finished_at IS NULL OR json_extract(extra_json, '$.outcome') = 'skipped') LIMIT 1
        `).get(id, ...this.#sessionParameters);
        if (unresolved) throw new Error("Successful chat task still has a tool call without a result.");
      }
      const insert = this.#prepareInsert("run_id, direction, kind, turn, created_at, updated_at, text, extra_json",
        "?, 'output', ?, ?, ?, ?, ?, ?");
      for (const part of run.content) {
        if (part.type === "tool" || !part.incomplete) continue;
        insert(id, part.type === "text" ? "assistant_text" : "assistant_reasoning", part.turn, finishedAt, finishedAt,
          part.text, JSON.stringify({ index: part.index, incomplete: true }));
      }
      this.#db.prepare(`
        UPDATE ${this.#eventTable} SET updated_at=?, extra_json=json_set(extra_json, '$.outcome', 'unknown')
        WHERE run_id=? AND kind='tool_call' AND finished_at IS NULL AND json_extract(extra_json, '$.outcome') IS NULL
          AND (started_at IS NOT NULL OR json_extract(extra_json, '$.registeredAt') IS NOT NULL)${this.#sessionFilter()}
      `).run(finishedAt, id, ...this.#sessionParameters);
      this.#db.prepare(`UPDATE ${this.#eventTable} SET updated_at=?, finished_at=?, extra_json=? WHERE id=?${this.#sessionFilter()}`)
        .run(run.updatedAt, finishedAt, JSON.stringify({ ...metadata(run), outcome: run.status }), id, ...this.#sessionParameters);
      const { changes } = this.#db.prepare(`
        UPDATE ${this.#stateTable} SET run_status='idle', active_run_id=NULL, updated_at=?
        WHERE ${this.#stateKey}=? AND active_run_id=?
      `).run(run.updatedAt, this.#stateId, id);
      if (changes !== 1) throw new Error("Chat task is no longer active.");
      return this.#readRun(this.#runEvents(id), undefined);
    });
  }
}
