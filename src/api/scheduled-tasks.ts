import { z } from "zod";
import { MessageTextSchema } from "./message-text.ts";

const timestamp = z.int().min(0).max(8_640_000_000_000_000);
const planName = z.string().trim().min(1).max(120);
const timezone = z.string().trim().min(1).max(80);
const page = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.int().min(1).max(10_000_000)).default(1);
export const SCHEDULED_TASK_PAGE_SIZE = 20;

export const ScheduledTaskSourceSchema = z.strictObject({
  planId: z.uuid(), runId: z.uuid(), planName, scheduledAt: timestamp, retryOfRunId: z.uuid().nullable(),
});
export type ScheduledTaskSource = z.infer<typeof ScheduledTaskSourceSchema>;

export const ScheduledTaskScheduleKindSchema = z.enum(["once", "cron"]);
export const ScheduledTaskExecutorKindSchema = z.enum(["script", "llm"]);
export const ScheduledTaskPlanStatusSchema = z.enum(["enabled", "paused", "exhausted"]);
export const ScheduledTaskRunStatusSchema = z.enum(["pending", "running", "completed", "failed", "skipped", "interrupted", "cancelled"]);

const schedule = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("once"), at: timestamp, timezone }),
  z.strictObject({ kind: z.literal("cron"), expression: z.string().trim().min(1).max(180), timezone }),
]);
const chatTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("persistent-chat") }),
  z.strictObject({ kind: z.literal("existing-session"), sessionId: z.uuid() }),
  z.strictObject({ kind: z.literal("new-session") }),
]);

export const ScheduledTaskActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("script"), path: z.string().trim().min(1).max(4096).refine(value => !value.includes("\0")) }),
  z.strictObject({ kind: z.literal("llm"), text: MessageTextSchema, target: chatTarget }),
]);
export const ScheduledTaskPlanInputSchema = z.strictObject({ name: planName, schedule, action: ScheduledTaskActionSchema });
export const ScheduledTaskPlanSchema = ScheduledTaskPlanInputSchema.extend({
  id: z.uuid(), status: ScheduledTaskPlanStatusSchema, nextRunAt: timestamp.nullable(), createdAt: timestamp, updatedAt: timestamp,
});
export const ScheduledTaskRunSchema = z.strictObject({
  id: z.uuid(), planId: z.uuid(), planName, action: ScheduledTaskActionSchema,
  status: ScheduledTaskRunStatusSchema, scheduledAt: timestamp, createdAt: timestamp, startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(), retryOfRunId: z.uuid().nullable(),
  chatScope: z.union([z.uuid(), z.literal("persistent-chat")]).nullable(),
  chatRunId: z.string().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value))).nullable(),
  scriptResult: z.strictObject({ exitCode: z.int().nullable(), stdout: z.string(), stderr: z.string(), truncated: z.boolean() }).nullable(),
  reason: z.strictObject({ code: z.string().min(1), message: z.string().min(1) }).nullable(),
  failureSeenAt: timestamp.nullable(),
});

export function isScheduledTaskFailure(status: z.infer<typeof ScheduledTaskRunStatusSchema>): boolean {
  return status === "failed" || status === "skipped" || status === "interrupted";
}

export const ScheduledTaskPlanQuerySchema = z.strictObject({
  page, status: ScheduledTaskPlanStatusSchema.optional(), executorKind: ScheduledTaskExecutorKindSchema.optional(),
  scheduleKind: ScheduledTaskScheduleKindSchema.optional(),
});
export const ScheduledTaskRunQuerySchema = z.strictObject({
  page, unreadOnly: z.union([z.boolean(), z.enum(["true", "false"]).transform(value => value === "true")]).optional(),
});
const pagination = { page: z.int().positive(), pageSize: z.literal(SCHEDULED_TASK_PAGE_SIZE), total: z.int().nonnegative() };
export const ScheduledTaskPlanPageSchema = z.strictObject({ ...pagination, items: z.array(ScheduledTaskPlanSchema) });
export const ScheduledTaskRunPageSchema = z.strictObject({ ...pagination, items: z.array(ScheduledTaskRunSchema) });
export const ScheduledTaskUpcomingSchema = z.strictObject({ serverNow: timestamp, plans: z.array(ScheduledTaskPlanSchema) });
export const ScheduledTaskSummarySchema = z.strictObject({ hasUnreadFailures: z.boolean(), chatRevision: z.int().nonnegative() });
export const ScheduledTaskPlanStatusInputSchema = z.strictObject({ enabled: z.boolean() });
export const ScheduledTaskRetryInputSchema = z.strictObject({ requestId: z.uuid() });
export const ScheduledTaskAcknowledgeSchema = z.strictObject({ ids: z.array(z.uuid()).max(SCHEDULED_TASK_PAGE_SIZE) });

export type ScheduledTaskAction = z.infer<typeof ScheduledTaskActionSchema>;
export type ScheduledTaskPlanInput = z.infer<typeof ScheduledTaskPlanInputSchema>;
export type ScheduledTaskPlan = z.infer<typeof ScheduledTaskPlanSchema>;
export type ScheduledTaskRun = z.infer<typeof ScheduledTaskRunSchema>;
export type ScheduledTaskPlanQuery = z.infer<typeof ScheduledTaskPlanQuerySchema>;
export type ScheduledTaskRunQuery = z.infer<typeof ScheduledTaskRunQuerySchema>;
export type ScheduledTaskPlanPage = z.infer<typeof ScheduledTaskPlanPageSchema>;
export type ScheduledTaskRunPage = z.infer<typeof ScheduledTaskRunPageSchema>;
export type ScheduledTaskUpcoming = z.infer<typeof ScheduledTaskUpcomingSchema>;
export type ScheduledTaskSummary = z.infer<typeof ScheduledTaskSummarySchema>;
