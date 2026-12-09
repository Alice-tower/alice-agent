import { z } from "zod";
import {
  ScheduledTaskAcknowledgeSchema, ScheduledTaskPlanInputSchema, ScheduledTaskPlanQuerySchema,
  ScheduledTaskPlanStatusInputSchema, ScheduledTaskRetryInputSchema, ScheduledTaskRunQuerySchema,
} from "../api/scheduled-tasks.ts";
import type { ScheduledTaskService } from "../scheduled-tasks/index.ts";

export async function scheduledTaskRoute(
  tasks: ScheduledTaskService, path: string[], method: string | undefined,
  query: URLSearchParams, readBody: (kind?: "message") => Promise<unknown>,
): Promise<{ status: number; body: unknown } | undefined> {
  const [resource, id, action] = path;
  if (method === "GET" && path.length === 1) {
    if (resource === "upcoming") return { status: 200, body: tasks.upcoming() };
    if (resource === "summary") return { status: 200, body: tasks.summary() };
    if (resource === "plans") return { status: 200, body: tasks.plans(ScheduledTaskPlanQuerySchema.parse(Object.fromEntries(query))) };
    if (resource === "runs") return { status: 200, body: tasks.runs(ScheduledTaskRunQuerySchema.parse(Object.fromEntries(query))) };
  }
  if (resource === "plans") {
    if (path.length === 1 && method === "POST") {
      return { status: 201, body: tasks.savePlan(ScheduledTaskPlanInputSchema.parse(await readBody("message"))) };
    }
    if (path.length === 2 && method === "PUT") {
      return { status: 200, body: tasks.savePlan(ScheduledTaskPlanInputSchema.parse(await readBody("message")), z.uuid().parse(id)) };
    }
    if (path.length === 3 && action === "status" && method === "PUT") {
      const { enabled } = ScheduledTaskPlanStatusInputSchema.parse(await readBody());
      return { status: 200, body: tasks.setEnabled(z.uuid().parse(id), enabled) };
    }
  }
  if (resource === "runs") {
    if (path.length === 2 && method === "GET") return { status: 200, body: tasks.run(z.uuid().parse(id)) };
    if (path.length === 2 && id === "ack" && method === "POST") {
      const { ids } = ScheduledTaskAcknowledgeSchema.parse(await readBody());
      return { status: 200, body: tasks.acknowledge(ids) };
    }
    if (path.length === 3 && action === "retry" && method === "POST") {
      const { requestId } = ScheduledTaskRetryInputSchema.parse(await readBody());
      return { status: 202, body: tasks.retry(z.uuid().parse(id), requestId) };
    }
  }
  return undefined;
}
