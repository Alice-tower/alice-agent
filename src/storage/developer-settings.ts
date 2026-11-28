import { readFile } from "node:fs/promises";
import { DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS, DeveloperSettingsSchema, type DeveloperSettings } from "../api/contracts.ts";
import type { DeveloperSettingsStore } from "../backend/index.ts";
import { writeJsonAtomically } from "./json-file.ts";

export class FileDeveloperSettingsStore implements DeveloperSettingsStore {
  readonly #path: string;
  constructor(path: string) { this.#path = path; }

  async load(): Promise<DeveloperSettings> {
    let contents: string;
    try { contents = await readFile(this.#path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { clientSessionTimeoutSeconds: DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS };
      throw error;
    }
    return DeveloperSettingsSchema.parse(JSON.parse(contents));
  }

  async save(settings: DeveloperSettings): Promise<void> {
    const parsed = DeveloperSettingsSchema.parse(settings);
    await writeJsonAtomically(this.#path, parsed);
  }
}
