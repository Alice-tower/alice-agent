import { readFile } from "node:fs/promises";
import { CompressionSettingsSchema, DEFAULT_COMPRESSION_THRESHOLD, type CompressionSettings } from "../api/contracts.ts";
import type { CompressionSettingsStore } from "./contracts.ts";
import { writeJsonAtomically } from "./json-file.ts";

export class FileCompressionSettingsStore implements CompressionSettingsStore {
  readonly #path: string;

  constructor(path: string) { this.#path = path; }

  async load(): Promise<CompressionSettings> {
    let contents: string;
    try { contents = await readFile(this.#path, "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { thresholdTokens: DEFAULT_COMPRESSION_THRESHOLD };
      throw error;
    }
    const settings = CompressionSettingsSchema.safeParse(JSON.parse(contents));
    if (!settings.success) throw new Error("Invalid persisted compression settings.", { cause: settings.error });
    return settings.data;
  }

  async save(settings: CompressionSettings): Promise<void> {
    await writeJsonAtomically(this.#path, CompressionSettingsSchema.parse(settings));
  }
}
