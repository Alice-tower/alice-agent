import { ApplicationError } from "../api/application-error.ts";
import type { ContextPreview, ContextPreviewInput } from "../api/contracts.ts";
import type { ContextService } from "../context/index.ts";
import type { PersistentChatService } from "../persistent-chat/index.ts";
import type { RunService } from "../runs/index.ts";
import type { ScheduledTaskService } from "../scheduled-tasks/index.ts";
import { scheduledInputSource } from "./scheduled-chat.ts";

const emptyReaders = {
  readHistory: () => ({ messages: [], runs: [] }),
  readPreviousInputAt: () => undefined,
};

export function previewContext(
  { usage, items, history, itemId, conversationId, scheduledPlanId, userMessage = "" }: ContextPreviewInput,
  { context, service, persistentChat, scheduledTasks }: {
    context: ContextService; service: RunService; persistentChat: PersistentChatService; scheduledTasks?: ScheduledTaskService;
  },
): Promise<ContextPreview> {
  if ((conversationId !== undefined && usage !== "session-chat") || (scheduledPlanId !== undefined && usage !== "scheduled-task")) {
    throw new ApplicationError(400, "context-preview-target", "预览目标与规则用途不匹配。");
  }

  const now = Date.now();
  const selection = { usage, items, history, itemId, createdAt: now };
  const sessionReaders = (id: string) => {
    if (!service.hasConversation(id)) throw new ApplicationError(404, "not-found", "对话不存在。");
    return service.contextReaders(id);
  };
  if (usage === "persistent-chat") {
    return context.preview({ ...selection, ...persistentChat.contextReaders(), userMessage });
  }
  if (usage === "session-chat") {
    return context.preview({
      ...selection, userMessage,
      ...(conversationId === undefined ? { ...emptyReaders, historyAvailable: false }
        : { ...sessionReaders(conversationId), targetLabel: "当前会话" }),
    });
  }
  if (scheduledPlanId === undefined) {
    return context.preview({ ...selection, ...emptyReaders, userMessage: "", historyAvailable: false, sourceAvailable: false });
  }

  const plan = scheduledTasks?.plan(scheduledPlanId);
  if (!plan) throw new ApplicationError(404, "scheduled-plan-not-found", "定时规则不存在。");
  if (plan.action.kind !== "llm") throw new ApplicationError(400, "context-preview-target", "请选择 LLM 定时规则。");
  const target = plan.action.target;
  const readers = target.kind === "persistent-chat" ? persistentChat.contextReaders()
    : target.kind === "existing-session" ? sessionReaders(target.sessionId) : emptyReaders;
  const planInput = { ...selection, ...readers, userMessage: itemId === undefined ? plan.action.text : "" };
  const scheduledAt = plan.nextRunAt;
  if (scheduledAt === null) return context.preview({ ...planInput, targetLabel: `${plan.name}（暂无下次触发）` });
  return context.preview({
    ...planInput, targetLabel: plan.name, createdAt: Math.max(now, scheduledAt),
    readInputSource: () => scheduledInputSource({ planName: plan.name, scheduledAt, retryOfRunId: null }),
  });
}
