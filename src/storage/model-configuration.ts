import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { ModelConfigurationRecordSchema, emptyModelConfiguration, type ModelConfigurationRecord, type ModelConfigurationStore } from "../provider/index.ts";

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
    return ModelConfigurationRecordSchema.parse(JSON.parse(contents));
  }
  async save(records: ModelConfigurationRecord): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(records, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
    } finally { await rm(temporary, { force: true }); }
  }
}
