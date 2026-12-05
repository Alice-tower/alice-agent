import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Cron } from "croner";
import { ApplicationError } from "../api/application-error.ts";
import { isRunActive } from "../api/contracts.ts";
import type { ExecutionSnapshot } from "../api/contracts.ts";
import { isScheduledTaskFailure } from "../api/scheduled-tasks.ts";
import type {
  ScheduledTaskPlan, ScheduledTaskPlanInput, ScheduledTaskPlanPage, ScheduledTaskPlanQuery,
  ScheduledTaskRun, ScheduledTaskRunPage, ScheduledTaskRunQuery, ScheduledTaskSource,
  ScheduledTaskSummary, ScheduledTaskUpcoming,
} from "../api/scheduled-tasks.ts";
import { executeScript } from "./script.ts";

export interface ScheduledTaskStore {
  plan(id: string): ScheduledTaskPlan | undefined;
  savePlan(plan: ScheduledTaskPlan): void;
  plans(query: ScheduledTaskPlanQuery): ScheduledTaskPlanPage;
  upcoming(): ScheduledTaskPlan[];
  due(cutoff: number, limit: number): ScheduledTaskPlan[];
  claim(plan: ScheduledTaskPlan, nextRunAt: number | null, run: ScheduledTaskRun): boolean;
  run(id: string): ScheduledTaskRun | undefined;
  runs(query: ScheduledTaskRunQuery): ScheduledTaskRunPage;
  addRun(run: ScheduledTaskRun): void;
  updateRun(run: ScheduledTaskRun): void;
  activeRuns(): ScheduledTaskRun[];
  hasActiveRun(planId: string, exceptId: string): boolean;
  assignChatScope(id: string, resolveScope: () => string): string;
  acknowledge(ids: readonly string[], at: number): void;
  hasUnreadFailures(): boolean;
}

type ChatRun = Pick<ExecutionSnapshot, "id" | "status" | "error" | "createdAt" | "updatedAt" | "finishedAt" | "scheduledTask">;

export interface ScheduledTaskChats {
  hasConversation(id: string): boolean;
  createConversation(): string;
  submit(scope: string, text: string, source: ScheduledTaskSource): ChatRun;
  findRequest(scope: string, requestId: string): ChatRun | undefined;
  waitForUpdate(scope: string, id: string, after: number, signal: AbortSignal): Promise<ChatRun>;
}

type Reason = NonNullable<ScheduledTaskRun["reason"]>;
type Schedule = ScheduledTaskPlan["schedule"];
const scanIntervalMs = 500;
// A timer may wake slightly late during normal operation. Older slots are misses.
const dispatchWindowMs = 2_000;
const maxSlotsPerScan = 100;
const missedOnRestart = { code: "missed-on-restart", message: "后端启动时原定触发时间已过。" };
const delayed = { code: "missed-deadline", message: "后端未能在原定时间启动任务。" };
const interrupted = { code: "interrupted", message: "后端停止前未能确认任务结果。" };

function nextTime(schedule: Schedule, after: number): number | null {
  if (schedule.kind === "once") return schedule.at > after ? schedule.at : null;
  return new Cron(schedule.expression, { timezone: schedule.timezone, mode: "5-part" }).nextRun(new Date(after))?.getTime() ?? null;
}

function sameSchedule(a: Schedule, b: Schedule): boolean {
  return a.kind === "once" ? b.kind === "once" && a.at === b.at
    : b.kind === "cron" && a.expression === b.expression && a.timezone === b.timezone;
}

function attempt(
  plan: Pick<ScheduledTaskPlan, "id" | "name" | "action">, scheduledAt: number, createdAt: number, id: string,
  retryOfRunId: string | null = null, chatScope: string | null = null,
): ScheduledTaskRun {
  return {
    id, planId: plan.id, planName: plan.name, action: plan.action, scheduledAt, createdAt, retryOfRunId, chatScope,
    status: "pending", startedAt: null, finishedAt: null, chatRunId: null, scriptResult: null, reason: null, failureSeenAt: null,
  };
}

export class ScheduledTaskService {
  readonly #store: ScheduledTaskStore;
  readonly #chats: ScheduledTaskChats;
  readonly #now: () => number;
  readonly #shutdown = new AbortController();
  readonly #running = new Set<Promise<void>>();
  #startedAt: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #chatRevision = 0;

  constructor(options: { store: ScheduledTaskStore; chats: ScheduledTaskChats; now?: () => number }) {
    this.#store = options.store;
    this.#chats = options.chats;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    if (this.#startedAt !== undefined || this.#shutdown.signal.aborted) return;
    this.#startedAt = this.#now();
    for (const run of this.#store.activeRuns()) this.#recover(run);
    this.#arm(0);
  }

  async stop(): Promise<void> {
    clearTimeout(this.#timer);
    this.#shutdown.abort();
    await Promise.all(this.#running);
  }

  plans(query: ScheduledTaskPlanQuery): ScheduledTaskPlanPage { return this.#store.plans(query); }
  runs(query: ScheduledTaskRunQuery): ScheduledTaskRunPage { return this.#store.runs(query); }
  upcoming(): ScheduledTaskUpcoming { return { serverNow: this.#now(), plans: this.#store.upcoming() }; }
  summary(): ScheduledTaskSummary {
    return { hasUnreadFailures: this.#store.hasUnreadFailures(), chatRevision: this.#chatRevision };
  }

  run(id: string): ScheduledTaskRun {
    const run = this.#store.run(id);
    if (!run) throw new ApplicationError(404, "scheduled-run-not-found", "定时任务记录不存在。");
    return run;
  }

  acknowledge(ids: readonly string[]): ScheduledTaskSummary {
    this.#store.acknowledge(ids, this.#now());
    return this.summary();
  }

  savePlan(input: ScheduledTaskPlanInput, id?: string): ScheduledTaskPlan {
    const previous = id === undefined ? undefined : this.#plan(id);
    const now = this.#now();
    const unchanged = previous && sameSchedule(input.schedule, previous.schedule);
    if (input.action.kind === "script" && !isAbsolute(input.action.path)) {
      throw new ApplicationError(400, "script-path", "请填写后端机器上的脚本绝对路径。");
    }
    if (input.action.kind === "llm" && input.action.target.kind === "existing-session" &&
      !this.#chats.hasConversation(input.action.target.sessionId)) {
      throw new ApplicationError(400, "scheduled-session-not-found", "目标普通会话不存在。");
    }
    this.#validateTimezone(input.schedule.timezone);
    const firstRunAt = unchanged ? null : this.#nextFuture(input.schedule, now);
    const settled = previous ? this.#settleBeforeChange(previous, now) : undefined;
    const nextRunAt = unchanged ? settled?.nextRunAt ?? null : firstRunAt;
    const status = unchanged && settled ? settled.status : settled?.status === "paused" ? "paused" : "enabled";
    const plan: ScheduledTaskPlan = {
      ...input, id: previous?.id ?? randomUUID(), status, nextRunAt: status === "enabled" ? nextRunAt : null,
      createdAt: previous?.createdAt ?? now, updatedAt: now,
    };
    this.#store.savePlan(plan);
    return plan;
  }

  setEnabled(id: string, enabled: boolean): ScheduledTaskPlan {
    let plan = this.#plan(id);
    if (plan.status === "exhausted") {
      if (enabled) throw new ApplicationError(409, "schedule-exhausted", "规则已无后续触发，请先修改触发时间。");
      return plan;
    }
    if ((plan.status === "enabled") === enabled) return plan;
    const now = this.#now();
    if (!enabled) {
      plan = this.#settleBeforeChange(plan, now);
      if (plan.status === "exhausted") return plan;
    }
    const nextRunAt = enabled ? this.#nextFuture(plan.schedule, now) : null;
    const updated: ScheduledTaskPlan = { ...plan, status: enabled ? "enabled" : "paused", nextRunAt, updatedAt: now };
    this.#store.savePlan(updated);
    return updated;
  }

  retry(id: string, requestId: string): ScheduledTaskRun {
    this.#assertDispatching();
    const existing = this.#store.run(requestId);
    if (existing) {
      if (existing.retryOfRunId === id) return existing;
      throw new ApplicationError(409, "request-conflict", "请求标识已用于其他执行。");
    }
    const previous = this.run(id);
    if (!isScheduledTaskFailure(previous.status)) {
      throw new ApplicationError(409, "scheduled-run-not-retryable", "只有失败、跳过或中断的记录可以补发。");
    }
    const run = attempt({ id: previous.planId, name: previous.planName, action: previous.action },
      previous.scheduledAt, this.#now(), requestId, previous.id, previous.chatScope);
    this.#store.addRun(run);
    this.#launch(run);
    return this.run(run.id);
  }

  #plan(id: string): ScheduledTaskPlan {
    const plan = this.#store.plan(id);
    if (!plan) throw new ApplicationError(404, "scheduled-plan-not-found", "定时规则不存在。");
    return plan;
  }

  #validateTimezone(timezone: string): void {
    try { new Intl.DateTimeFormat("en", { timeZone: timezone }); }
    catch { throw new ApplicationError(400, "schedule-timezone", "请填写有效的时区，例如 Asia/Shanghai。"); }
  }

  #nextFuture(schedule: Schedule, now: number): number {
    let next: number | null;
    try { next = nextTime(schedule, now); }
    catch { throw new ApplicationError(400, "schedule-expression", "请填写有效的五段 Cron 表达式。"); }
    if (next === null || next <= now) {
      throw new ApplicationError(400, "schedule-time", "定时规则需要有一个将来的触发时间。");
    }
    return next;
  }

  #assertDispatching(): void {
    if (this.#startedAt === undefined || this.#shutdown.signal.aborted) {
      throw new ApplicationError(503, "scheduler-unavailable", "定时调度暂不可用。");
    }
  }

  #arm(delay: number): void {
    this.#timer = setTimeout(() => {
      let remaining: boolean;
      try { remaining = this.#scan(); }
      catch {
        console.error("Scheduled task scan could not finish.");
        remaining = false;
      }
      if (!this.#shutdown.signal.aborted) this.#arm(remaining ? 0 : scanIntervalMs);
    }, delay);
    this.#timer.unref();
  }

  #scan(): boolean {
    const cutoff = this.#now();
    let remaining = maxSlotsPerScan;
    while (remaining > 0) {
      const due = this.#store.due(cutoff, remaining);
      if (!due.length) break;
      for (const plan of due) this.#dispatchSlot(plan);
      remaining -= due.length;
    }
    return remaining === 0;
  }

  #dispatchSlot(plan: ScheduledTaskPlan): void {
    const scheduledAt = plan.nextRunAt;
    if (scheduledAt === null) return;
    const now = this.#now();
    // Ignore a slot that became future-dated while reading due plans across a clock correction.
    if (scheduledAt > now) return;
    this.#registerSlot(plan, scheduledAt, now, this.#missReason(scheduledAt, now));
  }

  #missReason(scheduledAt: number, now: number): Reason | null {
    if (scheduledAt <= (this.#startedAt ?? now)) return missedOnRestart;
    return now - scheduledAt > dispatchWindowMs ? delayed : null;
  }

  #settleBeforeChange(plan: ScheduledTaskPlan, now: number): ScheduledTaskPlan {
    while (plan.nextRunAt !== null && plan.nextRunAt <= now) {
      const scheduledAt = plan.nextRunAt;
      this.#registerSlot(plan, scheduledAt, now, this.#missReason(scheduledAt, now) ??
        { code: "plan-changed", message: "触发尚未开始，规则已修改或暂停。" });
      plan = this.#plan(plan.id);
    }
    return plan;
  }

  #registerSlot(plan: ScheduledTaskPlan, scheduledAt: number, now: number, reason: Reason | null): void {
    let nextRunAt: number | null = null;
    try { nextRunAt = nextTime(plan.schedule, scheduledAt); }
    catch { reason ??= { code: "schedule-expression", message: "无法计算下一次触发，请检查定时规则。" }; }
    const run = attempt(plan, scheduledAt, now, randomUUID());
    if (reason) Object.assign(run, { status: "skipped", finishedAt: now, reason });
    if (this.#store.claim(plan, nextRunAt, run) && !reason) this.#launch(run);
  }

  #launch(run: ScheduledTaskRun): void {
    const done = this.#execute(run).catch(() => {
      console.error("Scheduled task result could not be saved.");
    });
    this.#running.add(done);
    void done.then(() => this.#running.delete(done));
  }

  async #execute(run: ScheduledTaskRun): Promise<void> {
    if (this.#store.hasActiveRun(run.planId, run.id)) {
      this.#finish(run, "skipped", { code: "plan-busy", message: "同一规则的上一次执行仍在运行。" });
      return;
    }
    try {
      if (run.action.kind === "llm") {
        await this.#runChat(run, run.action);
      } else {
        run.status = "running";
        run.startedAt = this.#now();
        this.#store.updateRun(run);
        const result = await executeScript(run.action.path, this.#shutdown.signal);
        run.scriptResult = result.output;
        if (!result.started) run.startedAt = null;
        this.#finish(run, result.status, result.reason);
      }
    } catch (error) {
      // Only read back an already accepted conversation input. It must never be submitted again.
      const conversationRun = this.#findChatRun(run);
      if (conversationRun) {
        if (run.chatRunId === null) this.#chatRevision++;
        if (this.#shutdown.signal.aborted && isRunActive(conversationRun.status)) return;
        this.#recoverChat(run, conversationRun);
        return;
      }
      const reason = error instanceof ApplicationError ? { code: error.code, message: error.message }
        : { code: "scheduled-execution", message: "定时任务未能完成。" };
      this.#finish(run, reason.code === "conversation-busy" ? "skipped" : "failed", reason);
    }
  }

  async #runChat(run: ScheduledTaskRun, action: Extract<ScheduledTaskPlan["action"], { kind: "llm" }>): Promise<void> {
    const scope = this.#store.assignChatScope(run.id, () => {
      const target = action.target;
      if (target.kind === "existing-session") return target.sessionId;
      return target.kind === "persistent-chat" ? "persistent-chat" : this.#chats.createConversation();
    });
    run.chatScope = scope;
    let chat = this.#chats.submit(scope, action.text, {
      planId: run.planId, planName: run.planName, runId: run.id, scheduledAt: run.scheduledAt, retryOfRunId: run.retryOfRunId,
    });
    this.#chatRevision++;
    run.chatRunId = chat.id;
    run.startedAt = chat.createdAt;
    run.status = "running";
    this.#store.updateRun(run);
    const signal = this.#shutdown.signal;
    while (isRunActive(chat.status) && !signal.aborted) {
      chat = await this.#chats.waitForUpdate(scope, chat.id, chat.updatedAt, signal);
    }
    // Leave a still-running conversation task open across shutdown so startup reconciles its settled outcome.
    if (isRunActive(chat.status)) return;
    this.#recoverChat(run, chat);
  }

  #findChatRun(run: ScheduledTaskRun): ChatRun | undefined {
    if (!run.chatScope) return undefined;
    const chat = this.#chats.findRequest(run.chatScope, run.id);
    return chat?.scheduledTask?.runId === run.id ? chat : undefined;
  }

  #recover(run: ScheduledTaskRun): void {
    const chat = this.#findChatRun(run);
    if (chat) this.#recoverChat(run, chat);
    else if (run.status === "pending") this.#finish(run, "skipped", missedOnRestart);
    else this.#finish(run, "interrupted", interrupted);
  }

  #recoverChat(run: ScheduledTaskRun, chat: ChatRun): void {
    run.chatRunId = chat.id;
    run.startedAt = chat.createdAt;
    if (chat.status === "completed") this.#finish(run, "completed", null, chat.finishedAt);
    else if (chat.status === "cancelled") this.#finish(run, "cancelled", chat.error ?? null, chat.finishedAt);
    else if (chat.status === "interrupted" || isRunActive(chat.status)) {
      this.#finish(run, "interrupted", chat.error ?? interrupted, chat.finishedAt);
    } else this.#finish(run, "failed", chat.error ?? { code: "model-failed", message: "对话执行未完成。" }, chat.finishedAt);
  }

  #finish(run: ScheduledTaskRun, status: ScheduledTaskRun["status"], reason: Reason | null, at = this.#now()): void {
    this.#store.updateRun({ ...run, status, reason, finishedAt: at });
  }
}
