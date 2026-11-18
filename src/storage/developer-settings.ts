import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_CLIENT_SESSION_TIMEOUT_SECONDS, DeveloperSettingsSchema, type DeveloperSettings } from "../api/contracts.ts";
import type { DeveloperSettingsStore } from "../backend/index.ts";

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
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.#path);
    } finally { await rm(temporary, { force: true }); }
  }
}
