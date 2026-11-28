import { readFile } from "node:fs/promises";
import { ModelConfigurationRecordSchema, emptyModelConfiguration, type ModelConfigurationRecord, type ModelConfigurationStore } from "../provider/index.ts";
import { writeJsonAtomically } from "./json-file.ts";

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
  save(records: ModelConfigurationRecord): Promise<void> {
    return writeJsonAtomically(this.path, records);
  }
}
