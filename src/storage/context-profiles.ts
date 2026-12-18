import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ContextConfigValueSchema, ContextItemIdSchema, ContextProfileSchema, ContextUsageSchema } from "../api/contracts.ts";
import type { ContextProfile, ContextProfileStore, StoredContextProfile } from "../context/index.ts";
import { writeJsonAtomically } from "./json-file.ts";

const currentVersion = 3;
const V2ProfileSchema = z.strictObject({
  usage: ContextUsageSchema, version: z.literal(2), items: z.record(ContextItemIdSchema, ContextConfigValueSchema),
});
const CurrentProfileSchema = ContextProfileSchema.extend({ version: z.literal(currentVersion) });
const LegacyProfileSchema = z.strictObject({
  usage: ContextUsageSchema,
  ruleIds: z.array(ContextItemIdSchema),
  toolIds: z.array(ContextItemIdSchema),
  version: z.literal(1).optional(),
});
const StoredContextProfilesSchema = z.array(z.union([CurrentProfileSchema, V2ProfileSchema, LegacyProfileSchema]));
const CurrentContextProfilesSchema = z.array(CurrentProfileSchema);

export class FileContextProfileStore implements ContextProfileStore {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  async load(): Promise<StoredContextProfile[] | undefined> {
    let contents: string;
    try { contents = await readFile(this.#path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
    return StoredContextProfilesSchema.parse(JSON.parse(contents));
  }

  async save(profiles: readonly ContextProfile[]): Promise<void> {
    const stored = profiles.map(profile => ({ ...profile, version: currentVersion }));
    await writeJsonAtomically(this.#path, CurrentContextProfilesSchema.parse(stored));
  }
}
