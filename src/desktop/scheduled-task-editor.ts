import { ScheduledTaskPlanInputSchema } from "../api/scheduled-tasks.ts";
import type { ScheduledTaskPlan, ScheduledTaskPlanInput } from "../api/scheduled-tasks.ts";
import type { DesktopBridge } from "./bridge.ts";

function field<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(`scheduled-plan-${id}`);
  if (!node) throw new Error(`Missing scheduled plan field: ${id}`);
  return node as T;
}

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function localDateTime(ms: number): string {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function showFields(fields: HTMLFieldSetElement, show: boolean) {
  fields.hidden = !show;
  fields.disabled = !show;
}

export class ScheduledTaskEditor {
  readonly #dialog = field<HTMLDialogElement>("dialog");
  readonly #form = field<HTMLFormElement>("form");
  readonly #fields = field<HTMLFieldSetElement>("fields");
  readonly #name = field<HTMLInputElement>("name");
  readonly #kind = field<HTMLSelectElement>("kind");
  readonly #once = field<HTMLInputElement>("once");
  readonly #cron = field<HTMLInputElement>("cron");
  readonly #timezone = field<HTMLInputElement>("timezone");
  readonly #action = field<HTMLSelectElement>("action");
  readonly #script = field<HTMLInputElement>("script");
  readonly #target = field<HTMLSelectElement>("target");
  readonly #session = field<HTMLSelectElement>("session");
  readonly #input = field<HTMLTextAreaElement>("input");
  readonly #feedback = field<HTMLElement>("feedback");
  readonly #cancel = field<HTMLButtonElement>("cancel");
  readonly #save = field<HTMLButtonElement>("save");
  readonly #bridge: DesktopBridge;
  readonly #onSaved: () => void;
  #plan?: ScheduledTaskPlan;
  #initialLocalTime = "";
  #generation = 0;
  #loadingSessions = false;
  #sessionsLoaded = false;
  #saving = false;

  constructor(bridge: DesktopBridge, onSaved: () => void) {
    this.#bridge = bridge;
    this.#onSaved = onSaved;
    this.#kind.addEventListener("change", () => this.#syncFields());
    this.#action.addEventListener("change", () => this.#syncFields());
    this.#target.addEventListener("change", () => this.#syncFields());
    this.#cancel.addEventListener("click", () => this.reset());
    this.#dialog.addEventListener("cancel", event => {
      event.preventDefault();
      if (!this.#saving) this.reset();
    });
    this.#form.addEventListener("submit", event => {
      event.preventDefault();
      void this.#submit();
    });
  }

  open(plan?: ScheduledTaskPlan) {
    this.reset();
    this.#plan = plan;
    field("dialog-title").textContent = plan ? "编辑定时规则" : "新建定时规则";
    field("once-zone").textContent = `本机时区 ${localZone}`;
    this.#name.value = plan?.name ?? "";
    this.#kind.value = plan?.schedule.kind ?? "once";
    if (plan?.schedule.kind === "once") this.#once.value = localDateTime(plan.schedule.at);
    this.#initialLocalTime = this.#once.value;
    this.#cron.value = plan?.schedule.kind === "cron" ? plan.schedule.expression : "";
    this.#timezone.value = plan?.schedule.timezone ?? localZone;
    this.#action.value = plan?.action.kind ?? "script";
    if (plan?.action.kind === "script") this.#script.value = plan.action.path;
    if (plan?.action.kind === "llm") {
      this.#input.value = plan.action.text;
      this.#target.value = plan.action.target.kind;
    }
    this.#syncFields();
    this.#dialog.showModal();
  }

  reset() {
    this.#generation++;
    this.#loadingSessions = false;
    this.#sessionsLoaded = false;
    this.#saving = false;
    this.#plan = undefined;
    this.#dialog.close();
    this.#form.reset();
    this.#session.replaceChildren();
    this.#setBusy(false);
    this.#showError();
  }

  #syncFields() {
    const once = this.#kind.value === "once";
    const script = this.#action.value === "script";
    const existingSession = !script && this.#target.value === "existing-session";
    showFields(field("once-fields"), once);
    showFields(field("cron-fields"), !once);
    showFields(field("script-fields"), script);
    showFields(field("llm-fields"), !script);
    showFields(field("session-fields"), existingSession);
    this.#updateSave();
    if (existingSession && !this.#sessionsLoaded && !this.#loadingSessions) void this.#loadSessions();
  }

  async #loadSessions() {
    const generation = this.#generation;
    const selected = this.#plan?.action.kind === "llm" && this.#plan.action.target.kind === "existing-session"
      ? this.#plan.action.target.sessionId : undefined;
    this.#loadingSessions = true;
    this.#session.replaceChildren(new Option("正在读取普通会话…", ""));
    this.#updateSave();
    try {
      const result = await this.#bridge.conversations();
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.#sessionsLoaded = true;
      const label = result.value.length ? "请选择普通会话" : "暂无普通会话";
      this.#session.replaceChildren(new Option(label, ""), ...result.value.map(item => new Option(item.title, item.id)));
      this.#session.value = selected ?? "";
    } catch (error) {
      if (generation === this.#generation) {
        this.#session.replaceChildren(new Option("无法读取普通会话", ""));
        this.#showError(error instanceof Error ? error.message : "无法读取普通会话。");
      }
    } finally {
      if (generation === this.#generation) {
        this.#loadingSessions = false;
        this.#updateSave();
      }
    }
  }

  #scheduleInput() {
    if (this.#kind.value === "cron") {
      return { kind: "cron", expression: this.#cron.value, timezone: this.#timezone.value } as const;
    }
    if (this.#plan?.schedule.kind === "once" && this.#once.value === this.#initialLocalTime) return this.#plan.schedule;
    const at = new Date(this.#once.value).getTime();
    if (Number.isFinite(at) && localDateTime(at).slice(0, this.#once.value.length) !== this.#once.value) {
      throw new Error("所填时间在本机时区中不存在，请选择其他时间。");
    }
    return { kind: "once", at, timezone: localZone } as const;
  }

  #readInput(): ScheduledTaskPlanInput {
    const action = this.#action.value === "script" ? { kind: "script", path: this.#script.value }
      : { kind: "llm", text: this.#input.value, target: { kind: this.#target.value,
        ...(this.#target.value === "existing-session" && { sessionId: this.#session.value }) } };
    const parsed = ScheduledTaskPlanInputSchema.safeParse({ name: this.#name.value, schedule: this.#scheduleInput(), action });
    if (!parsed.success) {
      const textIssue = parsed.error.issues.find(issue => issue.path[0] === "action" && issue.path[1] === "text");
      throw new Error(textIssue?.message ?? "请检查规则名称、触发时间和执行配置。");
    }
    return parsed.data;
  }

  async #submit() {
    if (this.#saving) return;
    const generation = this.#generation;
    try {
      const input = this.#readInput();
      this.#showError();
      this.#setBusy(true);
      const result = await this.#bridge.saveScheduledTaskPlan(input, this.#plan?.id);
      if (generation !== this.#generation) return;
      if (!result.ok) throw new Error(result.error);
      this.reset();
      this.#onSaved();
    } catch (error) {
      if (generation === this.#generation) this.#showError(error instanceof Error ? error.message : "无法保存规则。");
    } finally {
      if (generation === this.#generation) this.#setBusy(false);
    }
  }

  #showError(message = "") {
    this.#feedback.textContent = message;
    this.#feedback.hidden = !message;
    this.#feedback.dataset.error = String(!!message);
  }

  #setBusy(busy: boolean) {
    this.#saving = busy;
    this.#fields.disabled = busy;
    this.#cancel.disabled = busy;
    this.#save.textContent = busy ? "保存中…" : "保存规则";
    this.#updateSave();
  }

  #updateSave() {
    this.#save.disabled = this.#saving || (this.#action.value === "llm" && this.#target.value === "existing-session" && this.#loadingSessions);
  }
}
