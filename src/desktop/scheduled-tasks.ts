import { isScheduledTaskFailure, ScheduledTaskPlanQuerySchema } from "../api/scheduled-tasks.ts";
import type { ScheduledTaskPlan, ScheduledTaskRun, ScheduledTaskSummary, ScheduledTaskUpcoming } from "../api/scheduled-tasks.ts";
import type { BridgeResult, DesktopBridge } from "./bridge.ts";
import { reconcileChildren, reuseChild } from "./dom-reconcile.ts";
import { countdownLabel, scheduledPlanCard, scheduledRunCard, scheduledRunDetails, taskText, upcomingTaskCard } from "./scheduled-task-cards.ts";
import { ScheduledTaskEditor } from "./scheduled-task-editor.ts";

const tabNames = ["upcoming", "runs", "plans"] as const;
type Tab = typeof tabNames[number];
type PaginatedTab = Exclude<Tab, "upcoming">;
const refreshIntervalMs = 5_000;

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing scheduled tasks element: ${id}`);
  return node as T;
}

function unwrap<T>(value: BridgeResult<T>): T {
  if (!value.ok) throw new Error(value.error);
  return value.value;
}

function pagination(tab: PaginatedTab) {
  return {
    previous: element<HTMLButtonElement>(`scheduled-${tab}-previous`),
    next: element<HTMLButtonElement>(`scheduled-${tab}-next`),
    label: element(`scheduled-${tab}-page`),
  };
}

export class ScheduledTasks {
  readonly #bridge: DesktopBridge;
  readonly #openChat: (scope: string) => void;
  readonly #refreshChats: () => Promise<boolean>;
  readonly #editor: ScheduledTaskEditor;
  readonly #tabs = tabNames.map(name => ({ name, button: element<HTMLButtonElement>(`scheduled-${name}-tab`),
    panel: element(`scheduled-${name}-panel`), list: element(`scheduled-${name}-list`) }));
  readonly #sidebarDot = element("scheduled-task-sidebar-dot");
  readonly #runsDot = element("scheduled-task-runs-dot");
  readonly #feedback = element("scheduled-task-feedback");
  readonly #detailDialog = element<HTMLDialogElement>("scheduled-run-dialog");
  readonly #detail = element("scheduled-run-detail");
  readonly #pagination = { plans: pagination("plans"), runs: pagination("runs") };
  readonly #filters = { status: element<HTMLSelectElement>("scheduled-status-filter"), executorKind: element<HTMLSelectElement>("scheduled-action-filter"),
    scheduleKind: element<HTMLSelectElement>("scheduled-kind-filter") };
  readonly #acknowledging = new Set<string>();
  readonly #retryIds = new Map<string, string>();
  #summaryWork: Promise<void> = Promise.resolve();
  #summaryRequested = false;
  #chatRevision = 0;
  #connected = false;
  #visible = false;
  #epoch = 0;
  #tab: Tab = "upcoming";
  #page = { plans: 1, runs: 1 };
  #viewToken?: symbol;
  #listSignature = "";
  #detailRevision = 0;
  #mutating = false;
  #refreshTimer?: number;
  #countdownTimer?: number;
  #upcoming?: { at: number; serverNow: number; items: { countdown: HTMLElement; next: number }[] };

  constructor(bridge: DesktopBridge, openChat: (scope: string) => void, refreshChats: () => Promise<boolean>) {
    this.#bridge = bridge;
    this.#openChat = openChat;
    this.#refreshChats = refreshChats;
    this.#editor = new ScheduledTaskEditor(bridge, () => {
      this.#pollSummary();
      void this.#refresh(false);
    });
    for (const [index, tab] of this.#tabs.entries()) {
      tab.button.addEventListener("click", () => this.#activate(tab.name));
      tab.button.addEventListener("keydown", event => {
        const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: -index, End: tabNames.length - 1 - index };
        const offset = offsets[event.key];
        if (offset === undefined) return;
        event.preventDefault();
        const next = this.#tabs[(index + offset + this.#tabs.length) % this.#tabs.length];
        if (next) { this.#activate(next.name); next.button.focus(); }
      });
    }
    for (const name of ["plans", "runs"] as const) {
      this.#pagination[name].previous.addEventListener("click", () => this.#gotoPage(name, this.#page[name] - 1));
      this.#pagination[name].next.addEventListener("click", () => this.#gotoPage(name, this.#page[name] + 1));
    }
    for (const filter of Object.values(this.#filters)) filter.addEventListener("change", () => this.#gotoPage("plans", 1));
    element("new-scheduled-plan").addEventListener("click", () => this.#editor.open());
    element("close-scheduled-run").addEventListener("click", () => this.#closeDetail());
    this.#detailDialog.addEventListener("cancel", event => { event.preventDefault(); this.#closeDetail(); });
    const refreshExposedHistory = () => {
      if (this.#tab === "runs" && this.#historyExposed()) void this.#refresh(true);
    };
    document.addEventListener("visibilitychange", refreshExposedHistory);
    document.addEventListener("close", refreshExposedHistory, true);
  }

  connect() {
    this.reset();
    this.#connected = true;
    this.#poll();
    this.#refreshTimer = window.setInterval(() => this.#poll(), refreshIntervalMs);
    this.#countdownTimer = window.setInterval(() => this.#updateCountdown(), 1_000);
  }

  reset() {
    this.#epoch++;
    this.#connected = false;
    this.#visible = false;
    this.#mutating = false;
    this.#acknowledging.clear();
    this.#retryIds.clear();
    this.#summaryWork = Promise.resolve();
    this.#summaryRequested = false;
    this.#chatRevision = 0;
    clearInterval(this.#refreshTimer);
    clearInterval(this.#countdownTimer);
    this.#setRedDot(false);
    this.#page = { plans: 1, runs: 1 };
    for (const filter of Object.values(this.#filters)) filter.value = "";
    this.#editor.reset();
    this.#closeDetail();
    this.#activate("upcoming");
    this.#clearView();
    for (const tab of this.#tabs) tab.list.replaceChildren();
  }

  setVisible(visible: boolean) {
    if (this.#visible === visible) return;
    this.#visible = visible;
    this.#clearView();
    if (visible) { this.#pollSummary(); void this.#refresh(false); }
  }

  #activate(name: Tab) {
    this.#tab = name;
    for (const tab of this.#tabs) {
      const selected = tab.name === name;
      tab.button.setAttribute("aria-selected", String(selected));
      tab.button.tabIndex = selected ? 0 : -1;
      tab.panel.hidden = !selected;
    }
    this.#clearView();
    void this.#refresh(false);
  }

  #gotoPage(tab: PaginatedTab, page: number) {
    if (page < 1) return;
    this.#page[tab] = page;
    this.#clearView();
    void this.#refresh(false);
  }

  #targetTab() {
    const tab = this.#tabs.find(tab => tab.name === this.#tab);
    if (!tab) throw new Error(`Missing scheduled tasks tab: ${this.#tab}`);
    return tab;
  }

  #clearView() {
    this.#viewToken = undefined;
    this.#listSignature = "";
    this.#upcoming = undefined;
    this.#targetTab().list.replaceChildren();
    if (this.#tab !== "upcoming") this.#showPage(this.#tab, 1, 1);
    this.#showFeedback();
  }

  #poll() {
    this.#pollSummary();
    if (!this.#mutating && (this.#tab !== "runs" || this.#page.runs === 1)) void this.#refresh(true);
  }

  #pollSummary() {
    if (!this.#connected || this.#summaryRequested) return;
    this.#summaryRequested = true;
    this.#summaryOperation(async () => unwrap(await this.#bridge.scheduledTaskSummary()),
      () => { this.#summaryRequested = false; });
  }

  #summaryOperation(action: () => Promise<ScheduledTaskSummary>, cleanup: () => void, reportErrors = false) {
    const epoch = this.#epoch;
    this.#summaryWork = this.#summaryWork.then(async () => {
      if (epoch !== this.#epoch) return;
      try {
        const summary = await action();
        if (epoch !== this.#epoch) return;
        this.#setRedDot(summary.hasUnreadFailures);
        if (summary.chatRevision !== this.#chatRevision && await this.#refreshChats() && epoch === this.#epoch) {
          this.#chatRevision = summary.chatRevision;
        }
      } catch (error) {
        // A transient request failure leaves the last confirmed server value visible.
        if (epoch === this.#epoch && this.#visible && reportErrors) this.#showFeedback(error);
      } finally {
        if (epoch === this.#epoch) cleanup();
      }
    });
  }

  #setRedDot(unread: boolean) {
    this.#sidebarDot.hidden = !unread;
    this.#runsDot.hidden = !unread;
    const description = unread ? "有未读的定时任务异常" : "";
    element("open-scheduled-tasks").setAttribute("aria-description", description);
    element("scheduled-runs-tab").setAttribute("aria-description", description);
  }

  #acknowledge(runs: ScheduledTaskRun[]) {
    const ids = runs.filter(run => isScheduledTaskFailure(run.status) && run.failureSeenAt === null && !this.#acknowledging.has(run.id)).map(run => run.id);
    if (!ids.length) return;
    for (const id of ids) this.#acknowledging.add(id);
    this.#summaryOperation(async () => unwrap(await this.#bridge.acknowledgeScheduledTaskFailures(ids)),
      () => { for (const id of ids) this.#acknowledging.delete(id); }, true);
  }

  #historyExposed() { return !document.hidden && !document.querySelector("dialog[open]"); }

  async #refresh(background: boolean) {
    if (!this.#connected || !this.#visible || (background && this.#viewToken)) return;
    const token = this.#viewToken = Symbol();
    const { name, list } = this.#targetTab();
    if (!background) this.#showFeedback("正在读取…", false);
    try {
      if (name === "upcoming") {
        const upcoming = unwrap(await this.#bridge.scheduledTaskUpcoming());
        if (token !== this.#viewToken) return;
        this.#renderUpcoming(list, upcoming);
      } else if (name === "runs") {
        const page = unwrap(await this.#bridge.scheduledTaskRuns({ page: this.#page.runs }));
        if (token !== this.#viewToken || !this.#acceptPage(name, page)) return;
        this.#renderRuns(list, page.items);
        if (this.#historyExposed()) this.#acknowledge(page.items);
      } else {
        const query = ScheduledTaskPlanQuerySchema.parse({ page: this.#page.plans,
          ...Object.fromEntries(Object.entries(this.#filters).filter(([, field]) => field.value).map(([key, field]) => [key, field.value])) });
        const page = unwrap(await this.#bridge.scheduledTaskPlans(query));
        if (token !== this.#viewToken || !this.#acceptPage(name, page)) return;
        this.#renderPlans(list, page.items);
      }
      this.#showFeedback();
    } catch (error) {
      if (token === this.#viewToken) this.#showFeedback(error);
    } finally {
      if (token === this.#viewToken) this.#viewToken = undefined;
    }
  }

  #acceptPage(tab: PaginatedTab, result: { total: number; pageSize: number; page: number }): boolean {
    const last = Math.max(1, Math.ceil(result.total / result.pageSize));
    if (result.page > last) { this.#gotoPage(tab, last); return false; }
    this.#page[tab] = result.page;
    this.#showPage(tab, result.page, last);
    return true;
  }

  #showPage(tab: PaginatedTab, page: number, last: number) {
    const controls = this.#pagination[tab];
    controls.previous.disabled = page <= 1;
    controls.next.disabled = page >= last;
    controls.label.textContent = `第 ${page} / ${last} 页`;
    if (controls.label.parentElement) controls.label.parentElement.hidden = last <= 1;
  }

  #showFeedback(value?: unknown, failed = true) {
    this.#feedback.textContent = value instanceof Error ? value.message : typeof value === "string" ? value : value ? "无法读取定时任务。" : "";
    this.#feedback.hidden = !this.#feedback.textContent;
    this.#feedback.dataset.error = String(failed);
  }

  #renderUpcoming(list: HTMLElement, upcoming: ScheduledTaskUpcoming) {
    const items = upcoming.plans.flatMap(plan => plan.nextRunAt === null ? [] : [
      { next: plan.nextRunAt, ...upcomingTaskCard(plan, plan.nextRunAt, upcoming.serverNow) },
    ]);
    this.#upcoming = { serverNow: upcoming.serverNow, at: performance.now(), items };
    this.#replaceList(list, items.map(item => item.entry), "暂无即将执行的任务");
  }

  #updateCountdown() {
    if (!this.#visible || this.#tab !== "upcoming" || !this.#upcoming) return;
    const now = this.#upcoming.serverNow + performance.now() - this.#upcoming.at;
    let due = false;
    for (const item of this.#upcoming.items) {
      const remaining = item.next - now;
      item.countdown.textContent = countdownLabel(remaining);
      due ||= remaining <= 0;
    }
    if (due) void this.#refresh(true);
  }

  #renderRuns(list: HTMLElement, runs: ScheduledTaskRun[]) {
    const signature = JSON.stringify(runs.map(({ failureSeenAt: _failureSeenAt, ...run }) => run));
    if (signature === this.#listSignature) return;
    this.#listSignature = signature;
    this.#replaceList(list, runs.map(run => scheduledRunCard(run, () => this.#showDetail(run), button => {
      void this.#mutate(button, async () => {
        const requestId = this.#retryIds.get(run.id) ?? crypto.randomUUID();
        this.#retryIds.set(run.id, requestId);
        unwrap(await this.#bridge.retryScheduledTaskRun(run.id, requestId));
      }, () => { this.#retryIds.delete(run.id); if (this.#tab === "runs") this.#gotoPage("runs", 1); });
    })), "暂无执行记录");
  }

  #renderPlans(list: HTMLElement, plans: ScheduledTaskPlan[]) {
    const rows = plans.map(plan => {
      const signature = JSON.stringify([plan.name, plan.status, plan.schedule, plan.action]);
      return reuseChild(list, plan.id, signature, () => scheduledPlanCard(plan, () => this.#editor.open(plan), button => {
        void this.#mutate(button, async () => { unwrap(await this.#bridge.enableScheduledTaskPlan(plan.id, plan.status !== "enabled")); });
      }));
    });
    reconcileChildren(list, rows.length ? rows : [reuseChild(list, "empty", "", () => taskText("p", "暂无符合条件的规则", "scheduled-task-empty"))]);
  }

  #replaceList(list: HTMLElement, rows: HTMLElement[], empty: string) {
    list.replaceChildren(...(rows.length ? rows : [taskText("p", empty, "scheduled-task-empty")]));
  }

  async #mutate(button: HTMLButtonElement, action: () => Promise<void>, onSaved = () => { void this.#refresh(false); }) {
    if (this.#mutating || !this.#connected) return;
    const epoch = this.#epoch;
    this.#viewToken = undefined;
    this.#mutating = button.disabled = true;
    this.#showFeedback();
    try {
      await action();
      if (epoch === this.#epoch) { onSaved(); this.#pollSummary(); }
    } catch (error) {
      if (epoch === this.#epoch) this.#showFeedback(error);
    } finally {
      if (epoch === this.#epoch) this.#mutating = button.disabled = false;
    }
  }

  #showDetail(run: ScheduledTaskRun) {
    this.#detail.replaceChildren(...scheduledRunDetails(run, id => { void this.#loadDetail(id); }, scope => {
      this.#closeDetail();
      this.#openChat(scope);
    }));
    if (!this.#detailDialog.open) this.#detailDialog.showModal();
  }

  async #loadDetail(id: string) {
    const revision = ++this.#detailRevision;
    this.#detail.replaceChildren(taskText("p", "正在读取执行记录…"));
    try {
      const run = unwrap(await this.#bridge.scheduledTaskRun(id));
      if (revision === this.#detailRevision) this.#showDetail(run);
    } catch (error) {
      if (revision === this.#detailRevision) this.#detail.replaceChildren(taskText("p", error instanceof Error ? error.message : "无法读取执行记录。"));
    }
  }

  #closeDetail() {
    this.#detailRevision++;
    this.#detailDialog.close();
    this.#detail.replaceChildren();
  }
}
