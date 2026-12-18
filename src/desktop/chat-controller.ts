import { isRunActive, MessageBodySchema } from "../api/contracts.ts";
import type { ImageInfo, ChatMessage, Conversation, ExecutionSnapshot, ModelRequestScope, UserMessagePrefix } from "../api/contracts.ts";
import type { DesktopBridge, RunReference, RunUpdate } from "./bridge.ts";
import type { RendererSession } from "./renderer-session.ts";

type ChatBridge = Pick<DesktopBridge, "conversations" | "conversation" | "createConversation" | "persistentChat"
  | "uploadImage" | "submit" | "submitPersistentChat" | "watch" | "onRun" | "cancel">;

export interface ChatView {
  readonly title: string;
  readonly messages: readonly ChatMessage[];
  readonly runs: readonly ExecutionSnapshot[];
}

export interface ChatState {
  readonly conversations: readonly Conversation[];
  readonly selected?: ModelRequestScope;
  readonly detail?: ChatView;
  readonly currentRun?: ExecutionSnapshot;
  readonly loading: boolean;
  readonly sending: boolean;
  readonly uploading?: boolean;
  readonly cancelPending: boolean;
}

interface ChatEvents {
  change(state: ChatState, previous?: ChatState): void;
  selected(scope: ModelRequestScope): void;
  confirmed(text: string, revision: number): void;
  focus(): void;
  requestsChanged(): void;
  error(error?: unknown): void;
}

interface PendingSubmit {
  text: string;
  requestId: string;
  revision: number;
}

function runScope(target: ModelRequestScope): RunReference["scope"] {
  return target === "persistent-chat" ? "persistent-chat" : "conversation";
}

function assistantEntry(run: ExecutionSnapshot): ChatMessage {
  return {
    id: `assistant:${run.id}`, runId: run.id, role: "assistant",
    createdAt: run.messageCreatedAt ?? run.finishedAt ?? run.createdAt,
  };
}

function userEntry(target: ModelRequestScope, run: ExecutionSnapshot, text: string, userPrefix?: UserMessagePrefix, images?: ImageInfo[]): ChatMessage {
  return {
    id: target === "persistent-chat" ? run.requestId : run.id, runId: run.id, role: "user", text, createdAt: run.createdAt,
    ...(userPrefix && { userPrefix }), ...(images && { images }),
  };
}

// Responses can arrive out of order. A terminal snapshot cannot become active again.
function latestRun(current: ExecutionSnapshot | undefined, next: ExecutionSnapshot | undefined) {
  if (next && current?.id === next.id &&
      (next.updatedAt < current.updatedAt || (!isRunActive(current.status) && isRunActive(next.status)))) return current;
  return next;
}

export class ChatController {
  readonly #bridge: ChatBridge;
  readonly #session: RendererSession;
  readonly #events: ChatEvents;
  readonly #pendingSubmits = new Map<ModelRequestScope, Map<string, PendingSubmit>>();
  readonly #pendingCancels = new Set<string>();
  #upload?: AbortController;
  #selectionGeneration = 0;
  #historyGeneration = 0;
  #listGeneration = 0;
  #state: ChatState = { conversations: [], loading: false, sending: false, cancelPending: false };

  constructor(bridge: ChatBridge, session: RendererSession, events: ChatEvents) {
    this.#bridge = bridge;
    this.#session = session;
    this.#events = events;
    bridge.onRun(update => this.#onRun(update));
  }

  get state() { return this.#state; }

  get canSend() {
    const { loading, sending, currentRun } = this.#state;
    return !loading && !sending && !isRunActive(currentRun?.status);
  }

  get canCancel() {
    const { selected, currentRun, loading, cancelPending } = this.#state;
    return !loading && !cancelPending && selected !== undefined && currentRun?.status === "running";
  }

  #update(change: Partial<Omit<ChatState, "cancelPending">> = {}) {
    const previous = this.#state;
    const next = { ...previous, ...change };
    const { selected, detail, currentRun } = next;
    next.cancelPending = selected !== undefined && !!currentRun && this.#pendingCancels.has(this.#cancelKey(selected, currentRun.id));
    // Keep the accepted run visible when a new submission arrives before history catches up.
    if (detail && currentRun && (detail !== previous.detail || currentRun !== previous.currentRun)) {
      const index = detail.runs.findIndex(run => run.id === currentRun.id);
      if (detail.runs[index] !== currentRun) {
        const runs = [...detail.runs];
        if (index < 0) runs.push(currentRun);
        else runs[index] = currentRun;
        next.detail = { ...detail, runs };
      }
    }
    this.#state = next;
    this.#events.change(this.#state, previous);
  }

  startConnecting() {
    this.#upload?.abort();
    this.#update({ sending: false, uploading: false });
    this.#events.error();
  }

  reset() {
    this.#upload?.abort();
    this.#selectionGeneration++;
    this.#historyGeneration++;
    this.#listGeneration++;
    this.#pendingSubmits.clear();
    this.#pendingCancels.clear();
    this.#state = { conversations: [], loading: false, sending: false, cancelPending: false };
    this.#events.change(this.#state);
  }

  async initialize() {
    const selection = this.#selectionGeneration;
    await this.refreshConversations();
    const first = this.#state.conversations[0];
    if (selection === this.#selectionGeneration && first) await this.select(first.id);
  }

  async refreshConversations(): Promise<boolean> {
    const generation = ++this.#listGeneration;
    const conversations = await this.#session.unwrap(this.#bridge.conversations());
    if (generation !== this.#listGeneration) return false;
    this.#update({ conversations });
    return true;
  }

  async #read(target: ModelRequestScope): Promise<ChatView> {
    if (target !== "persistent-chat") {
      const { conversation, messages, runs } = await this.#session.unwrap(this.#bridge.conversation(target));
      return { title: conversation.title, messages, runs };
    }
    const { entries } = await this.#session.unwrap(this.#bridge.persistentChat());
    const messages = entries.flatMap(({ text, run, userPrefix, images }) => [userEntry(target, run, text, userPrefix, images), assistantEntry(run)]);
    return { title: "常驻对话", messages, runs: entries.map(entry => entry.run) };
  }

  #acceptHistory(target: ModelRequestScope, detail: ChatView): boolean {
    const { selected, currentRun } = this.#state;
    const current = selected === target ? currentRun : undefined;
    // A history request can precede the receipt of a newer submission.
    const accepted = !current || detail.runs.some(run => run.id === current.id);
    if (accepted) {
      const run = latestRun(current, detail.runs.findLast(item => isRunActive(item.status)) ?? detail.runs.at(-1));
      if (run && !detail.messages.some(item => item.runId === run.id && item.role === "assistant")) {
        detail = { ...detail, messages: [...detail.messages, assistantEntry(run)] };
      }
      this.#update({ selected: target, detail, currentRun: run });
    }
    this.#confirm(target, detail.runs);
    return accepted;
  }

  #watch(target: ModelRequestScope) {
    const run = this.#state.currentRun;
    const watched = run && isRunActive(run.status) ? { scope: runScope(target), id: run.id } : undefined;
    return this.#session.unwrap(this.#bridge.watch(watched));
  }

  async select(target: ModelRequestScope) {
    const generation = ++this.#selectionGeneration;
    this.#update({ loading: true });
    try {
      const detail = await this.#read(target);
      if (generation !== this.#selectionGeneration) return;
      this.#acceptHistory(target, detail);
      this.#events.selected(target);
      await this.#watch(target);
    } catch (error) {
      if (generation === this.#selectionGeneration) throw error;
    } finally {
      if (generation === this.#selectionGeneration) this.#update({ loading: false });
    }
  }

  async #refresh(target: ModelRequestScope, background = false): Promise<boolean> {
    const generation = ++this.#historyGeneration;
    const selection = this.#selectionGeneration;
    const isCurrent = () => generation === this.#historyGeneration && selection === this.#selectionGeneration && target === this.#state.selected;
    try {
      const detail = await this.#read(target);
      if (!isCurrent()) return false;
      const previous = this.#state.currentRun?.id;
      if (!this.#acceptHistory(target, detail)) return false;
      if (this.#state.currentRun?.id !== previous) {
        if (isRunActive(this.#state.currentRun?.status)) await this.#watch(target);
        else if (background) this.#events.requestsChanged();
      }
      if (!background && target !== "persistent-chat") await this.refreshConversations();
      return isCurrent();
    } catch (error) {
      if (!background && isCurrent()) this.#events.error(error);
      return false;
    }
  }

  async refresh(): Promise<boolean> {
    const { selected, loading } = this.#state;
    if (loading) return false;
    const [list, chat] = await Promise.all([this.refreshConversations(), selected === undefined || this.#refresh(selected, true)]);
    return list && chat;
  }

  async create() {
    const selection = this.#selectionGeneration;
    const created = await this.#session.unwrap(this.#bridge.createConversation());
    await this.refreshConversations();
    if (selection !== this.#selectionGeneration) return;
    await this.select(created.id);
    this.#events.focus();
    return created.id;
  }

  #confirm(target: ModelRequestScope, runs: readonly ExecutionSnapshot[]) {
    const drafts = this.#pendingSubmits.get(target);
    if (!drafts || this.#state.selected !== target) return;
    const confirmed = new Set(runs.map(run => run.requestId));
    for (const [key, { text, requestId, revision }] of drafts) {
      if (!confirmed.has(requestId)) continue;
      drafts.delete(key);
      this.#events.confirmed(text, revision);
    }
    if (!drafts.size) this.#pendingSubmits.delete(target);
  }

  async send(text: string, revision: number, files: readonly File[] = []) {
    if ((!text && !files.length) || !this.canSend) return;
    const message = MessageBodySchema.safeParse(text);
    if (!message.success) return this.#events.error(message.error.issues[0]?.message ?? "消息正文无效。");
    const generation = this.#session.generation;
    let target = this.#state.selected;
    this.#events.error();
    const upload = files.length ? new AbortController() : undefined;
    this.#upload = upload;
    this.#update({ sending: true });
    try {
      target ??= await this.create();
      if (upload?.signal.aborted || generation !== this.#session.generation || this.#state.selected !== target) return;
      if (target === undefined) throw new Error("请先建立会话。");
      const selection = this.#selectionGeneration;
      // The ordered IDs are only known after upload. A history refresh can confirm
      // and remove the original submission while those uploads are in flight.
      const pendingAtStart = upload && new Map(this.#pendingSubmits.get(target));
      const imageIds: string[] = [];
      if (upload) {
        this.#update({ uploading: true });
        const stale = () => upload.signal.aborted || generation !== this.#session.generation || selection !== this.#selectionGeneration;
        for (const file of files) {
          const bytes = await file.arrayBuffer();
          if (stale()) return;
          const info = await this.#session.unwrap(this.#bridge.uploadImage(bytes), generation);
          if (stale()) return;
          imageIds.push(info.id);
        }
        this.#update({ uploading: false });
      }
      const drafts = this.#pendingSubmits.get(target) ?? new Map<string, PendingSubmit>();
      const key = JSON.stringify([message.data, ...imageIds]);
      const retry = pendingAtStart?.get(key);
      if (retry && !drafts.has(key)) {
        if (retry.revision !== revision) this.#events.confirmed(text, revision);
        return;
      }
      const requestId = drafts.get(key)?.requestId ?? crypto.randomUUID();
      drafts.set(key, { requestId, text, revision });
      this.#pendingSubmits.set(target, drafts);
      const input = { requestId, text: message.data, ...(imageIds.length && { imageIds }) };
      const run = await this.#session.unwrap(target === "persistent-chat"
        ? this.#bridge.submitPersistentChat(input) : this.#bridge.submit(target, input), generation);
      if (run.requestId !== requestId) throw new Error("后端返回的提交结果与请求不匹配。");
      this.#confirm(target, [run]);
      const { selected, detail } = this.#state;
      if (selection !== this.#selectionGeneration || selected !== target || !detail) return;
      const messages = [...detail.messages];
      for (const item of [userEntry(target, run, text, run.userPrefix, run.images), assistantEntry(run)]) {
        if (!messages.some(existing => existing.runId === run.id && existing.role === item.role)) messages.push(item);
      }
      this.#update({ detail: { ...detail, messages }, currentRun: latestRun(this.#state.currentRun, run) });
      void this.#watch(target).catch(error => { if (selection === this.#selectionGeneration) this.#events.error(error); });
      void this.#refresh(target);
    } catch (error) {
      if (!upload?.signal.aborted && generation === this.#session.generation && this.#state.selected === target) this.#events.error(error);
    } finally {
      if (generation === this.#session.generation && !upload?.signal.aborted) this.#update({ sending: false, uploading: false });
    }
  }

  #cancelKey(target: ModelRequestScope, id: string) {
    return `${this.#session.generation}:${runScope(target)}:${id}`;
  }

  async cancel() {
    if (this.#state.uploading) {
      this.#upload?.abort();
      this.#update({ uploading: false, sending: false });
      return;
    }
    const { selected, currentRun } = this.#state;
    if (selected === undefined || !currentRun || !this.canCancel) return;
    const id = currentRun.id;
    const key = this.#cancelKey(selected, id);
    this.#pendingCancels.add(key);
    this.#update();
    try {
      const run = await this.#session.unwrap(this.#bridge.cancel({ scope: runScope(selected), id }));
      if (this.#state.selected !== selected || this.#state.currentRun?.id !== id) return;
      this.#update({ currentRun: latestRun(this.#state.currentRun, run) });
    } catch (error) { this.#events.error(error); }
    finally {
      if (this.#pendingCancels.delete(key)) this.#update();
    }
  }

  #onRun({ scope, run }: RunUpdate) {
    const { selected, currentRun } = this.#state;
    if (selected === undefined || scope !== runScope(selected) || run.id !== currentRun?.id) return;
    const completedRound = run.turns > currentRun.turns;
    this.#update({ currentRun: latestRun(currentRun, run) });
    if (completedRound || !isRunActive(run.status)) this.#events.requestsChanged();
    if (!isRunActive(run.status)) void this.#refresh(selected);
  }
}
