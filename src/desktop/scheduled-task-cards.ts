import { isScheduledTaskFailure } from "../api/scheduled-tasks.ts";
import type { ScheduledTaskPlan, ScheduledTaskRun } from "../api/scheduled-tasks.ts";

const runStatus: Record<ScheduledTaskRun["status"], string> = {
  pending: "待执行", running: "执行中", completed: "成功", failed: "失败", skipped: "未执行", interrupted: "已中断", cancelled: "已取消",
};
const planStatus: Record<ScheduledTaskPlan["status"], string> = {
  enabled: "已启用", paused: "已暂停", exhausted: "已耗尽",
};
const targetLabels = { "persistent-chat": "常驻对话", "existing-session": "已有普通会话", "new-session": "每次新建普通会话" };

export function taskText<K extends keyof HTMLElementTagNameMap>(tag: K, value: string, className?: string) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

export function taskButton(label: string, onClick: (button: HTMLButtonElement) => void) {
  const button = taskText("button", label, "settings-secondary");
  button.type = "button";
  button.addEventListener("click", () => onClick(button));
  return button;
}

function card(title: string, status: HTMLElement) {
  const entry = document.createElement("article");
  entry.className = "scheduled-task-card";
  const header = document.createElement("header");
  header.className = "scheduled-task-card-header";
  header.append(taskText("h3", title), status);
  entry.append(header);
  return entry;
}

function actions(...buttons: HTMLButtonElement[]) {
  const row = document.createElement("div");
  row.className = "scheduled-task-actions";
  row.append(...buttons);
  return row;
}

function timeLabel(ms: number, zone?: string) {
  return new Date(ms).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short", timeZone: zone });
}

function actionLabel(action: ScheduledTaskPlan["action"]) {
  return action.kind === "script" ? "脚本" : `LLM · ${targetLabels[action.target.kind]}`;
}

export function countdownLabel(ms: number): string {
  if (ms <= 0) return "等待更新";
  const seconds = Math.ceil(ms / 1_000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3_600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  if (minutes) return `${minutes} 分 ${remainder} 秒`;
  return `${remainder} 秒`;
}

export function upcomingTaskCard(plan: ScheduledTaskPlan, nextAt: number, now: number) {
  const countdown = taskText("span", countdownLabel(nextAt - now), "scheduled-countdown");
  const entry = card(plan.name, countdown);
  entry.append(taskText("p", `${timeLabel(nextAt, plan.schedule.timezone)} · ${actionLabel(plan.action)}`));
  return { entry, countdown };
}

export function scheduledPlanCard(plan: ScheduledTaskPlan, edit: () => void, toggle: (button: HTMLButtonElement) => void) {
  const entry = card(plan.name, taskText("span", planStatus[plan.status], "scheduled-run-status"));
  const schedule = plan.schedule.kind === "once" ? `一次性 · ${timeLabel(plan.schedule.at, plan.schedule.timezone)}`
    : `${plan.schedule.expression} · ${plan.schedule.timezone}`;
  entry.append(taskText("p", `${actionLabel(plan.action)} · ${schedule}`));
  if (plan.action.kind === "script") entry.append(taskText("p", plan.action.path));
  const editButton = taskButton("编辑", edit);
  editButton.setAttribute("aria-label", `编辑 ${plan.name}`);
  const buttons = [editButton];
  if (plan.status !== "exhausted") buttons.push(taskButton(plan.status === "enabled" ? "暂停" : "启用", toggle));
  entry.append(actions(...buttons));
  return entry;
}

export function scheduledRunCard(run: ScheduledTaskRun, detail: () => void, retry: (button: HTMLButtonElement) => void) {
  const entry = card(run.planName, taskText("span", runStatus[run.status], "scheduled-run-status"));
  const failed = isScheduledTaskFailure(run.status);
  entry.dataset.failed = String(failed);
  const when = run.retryOfRunId ? `补发 · ${timeLabel(run.createdAt)}` : `原定 ${timeLabel(run.scheduledAt)}`;
  entry.append(taskText("p", `${when} · ${actionLabel(run.action)}`));
  if (run.reason) entry.append(taskText("p", run.reason.message, "scheduled-run-reason"));
  const detailButton = taskButton("详情", detail);
  detailButton.setAttribute("aria-label", `查看 ${run.planName} 的执行详情`);
  const buttons = [detailButton];
  if (failed) buttons.push(taskButton("补发", retry));
  entry.append(actions(...buttons));
  return entry;
}

export function scheduledRunDetails(run: ScheduledTaskRun, original: (id: string) => void, chat: (scope: string) => void) {
  const children: HTMLElement[] = [taskText("h3", run.planName), taskText("p", `${runStatus[run.status]} · ${actionLabel(run.action)}`)];
  children.push(taskText("p", `原定时间 ${timeLabel(run.scheduledAt)}`));
  if (run.retryOfRunId) children.push(taskText("p", `补发登记 ${timeLabel(run.createdAt)}`));
  if (run.startedAt !== null) children.push(taskText("p", `实际开始 ${timeLabel(run.startedAt)}`));
  if (run.finishedAt !== null) children.push(taskText("p", `结束时间 ${timeLabel(run.finishedAt)}`));
  if (run.reason) children.push(taskText("p", run.reason.message));
  children.push(taskText("h3", run.action.kind === "script" ? "执行路径" : "输入指令"));
  children.push(taskText("pre", run.action.kind === "script" ? run.action.path : run.action.text));
  if (run.scriptResult) {
    if (run.scriptResult.exitCode !== null) children.push(taskText("p", `退出码 ${run.scriptResult.exitCode}`));
    if (run.scriptResult.truncated) children.push(taskText("p", "输出已截断"));
    if (run.scriptResult.stdout) children.push(taskText("h3", "标准输出"), taskText("pre", run.scriptResult.stdout));
    if (run.scriptResult.stderr) children.push(taskText("h3", "错误输出"), taskText("pre", run.scriptResult.stderr));
  }
  const buttons: HTMLButtonElement[] = [];
  const sourceId = run.retryOfRunId;
  if (sourceId) buttons.push(taskButton("查看原记录", () => original(sourceId)));
  const scope = run.chatScope;
  if (scope && run.chatRunId) buttons.push(taskButton("打开对话", () => chat(scope)));
  if (buttons.length) children.push(actions(...buttons));
  return children;
}
