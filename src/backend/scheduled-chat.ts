import { ApplicationError } from "../api/application-error.ts";
import type { ScheduledTaskSource } from "../api/scheduled-tasks.ts";
import type { PersistentChatService } from "../persistent-chat/index.ts";
import { ModelConfigurationError } from "../provider/index.ts";
import type { RunService } from "../runs/index.ts";
import type { ScheduledTaskChats } from "../scheduled-tasks/index.ts";

export function scheduledInputSource({ planName, scheduledAt, retryOfRunId }: Pick<ScheduledTaskSource, "planName" | "scheduledAt" | "retryOfRunId">) {
  return { scheduledTask: { planName, scheduledAt: new Date(scheduledAt).toISOString(), retry: retryOfRunId !== null } };
}

export function scheduledChatAdapter(service: RunService, persistentChat: PersistentChatService): ScheduledTaskChats {
  return {
    hasConversation: id => service.hasConversation(id),
    createConversation: () => service.createConversation().id,
    submit(scope, text, source) {
      const input = { requestId: source.runId, text };
      const origin = {
        scheduledTask: source,
        readInputSource: () => scheduledInputSource(source),
      };
      try {
        return scope === "persistent-chat" ? persistentChat.submit(input, origin) : service.submit(scope, input, origin);
      } catch (error) {
        if (error instanceof ModelConfigurationError) throw new ApplicationError(error.status, "model-configuration", error.message);
        throw error;
      }
    },
    findRequest(scope, id) {
      const existing = scope === "persistent-chat" ? persistentChat.findRequest(id) : service.findRequest(scope, id);
      return existing?.scheduledTask?.runId === id ? existing : undefined;
    },
    waitForUpdate: (scope, id, after, signal) => (scope === "persistent-chat" ? persistentChat : service).waitForUpdate(id, after, signal),
  };
}
