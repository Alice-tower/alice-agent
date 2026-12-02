import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ModelUsageDetailsSchema } from "../api/contracts.ts";
import { ModelConfigurationRecordSchema, emptyModelConfiguration, type ModelConfigurationRecord, type ModelConfigurationStore } from "../provider/index.ts";
import { writeJsonAtomically } from "./json-file.ts";

const legacyModelConfigurationSchema = z.strictObject({
  ...ModelConfigurationRecordSchema.shape,
  usages: z.array(ModelUsageDetailsSchema.extend({ usage: z.enum(["default", "chat", "title"]) })),
});

/** Atomic metadata snapshots; credential values live exclusively in SecretStore. */
export class FileModelConfigurationStore implements ModelConfigurationStore {
  readonly path: string;
  constructor(path: string) { this.path = path; }
  async load(): Promise<ModelConfigurationRecord> {
    let contents: string;
    try { contents = await readFile(this.path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return emptyModelConfiguration();
      throw error;
    }
    const saved: unknown = JSON.parse(contents);
    const current = ModelConfigurationRecordSchema.safeParse(saved);
    if (current.success) return current.data;

    const legacy = legacyModelConfigurationSchema.safeParse(saved);
    if (!legacy.success) throw current.error;
    const { providers, policies, usages } = legacy.data;
    const policyByUsage = new Map(usages.map(({ usage, primaryPolicyId }) => [usage, primaryPolicyId]));
    const policyIds = new Set(policies.map(policy => policy.id));
    if (policyByUsage.size !== usages.length || usages.some(({ primaryPolicyId }) => primaryPolicyId !== null && !policyIds.has(primaryPolicyId))) {
      throw new Error("Invalid model configuration references.");
    }

    const persistentPolicyId = policyByUsage.get("default") ?? null;
    const migrated = ModelConfigurationRecordSchema.parse({ providers, policies, usages: [
      { usage: "chat", primaryPolicyId: policyByUsage.get("chat") ?? persistentPolicyId },
      { usage: "persistent-chat", primaryPolicyId: persistentPolicyId },
    ] });
    await this.save(migrated);
    return migrated;
  }
  save(records: ModelConfigurationRecord): Promise<void> {
    return writeJsonAtomically(this.path, records);
  }
}
