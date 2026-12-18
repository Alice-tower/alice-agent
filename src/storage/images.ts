import { createHash, randomUUID } from "node:crypto";
import { constants, renameSync } from "node:fs";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { ApplicationError } from "../api/application-error.ts";
import { ImageIdSchema, MAX_IMAGE_BYTES, type ImageInfo } from "../api/contracts.ts";

type Source = "user" | "tool";
const maxPixels = 50_000_000;
const maxEdge = 2560;
const formats = new Set(["jpeg", "png", "webp", "gif"]);
const invalid = () => new ApplicationError(422, "invalid-image", "图片已损坏、像素过多或格式不支持。");
const regularFileRequired = "请提供普通图片文件的路径。";
const tooLarge = () => new ApplicationError(413, "body-too-large", "单张图片不能超过 20 MiB。");

// Only known file failures are recoverable. Never expose raw paths or OS errors to the model.
export function imageFileErrorMessage(error: unknown): string | undefined {
  if (error instanceof ApplicationError) return error.message;
  if (!(error instanceof Error) || !("code" in error)) return;
  switch (error.code) {
    case "ELOOP":
    case "ENOTDIR":
    case "ENOENT": return "后端找不到该图片文件。";
    case "EISDIR":
    case "ENXIO": return regularFileRequired;
    case "EIO":
    case "ESTALE":
    case "ENODEV":
    case "EACCES":
    case "EPERM": return "后端无法访问该图片文件。";
    case "ENAMETOOLONG": return "图片路径过长。";
  }
}

function imageId(source: Source, bytes: Buffer) {
  return `${source}_${createHash("sha256").update(bytes).digest("hex")}`;
}

async function convert(bytes: Buffer) {
  if (bytes.length > MAX_IMAGE_BYTES) throw tooLarge();
  try {
    const image = sharp(bytes, { page: 0, pages: 1, limitInputPixels: maxPixels, failOn: "warning" });
    const metadata = await image.metadata();
    if (!formats.has(metadata.format)) throw invalid();
    return await image.autoOrient()
      .resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
  } catch {
    throw invalid();
  }
}

async function readBounded(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new ApplicationError(422, "invalid-image", regularFileRequired);
    if (!info.size) throw invalid();
    if (info.size > limit) throw tooLarge();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    return bytes;
  } finally { await file.close(); }
}

export class FileImageStore {
  readonly #root: string;
  constructor(root: string) { this.#root = root; }

  async snapshot(path: string, signal: AbortSignal): Promise<ImageInfo> {
    signal.throwIfAborted();
    // Reject devices and sockets before open. readBounded rechecks the opened file in case the path changed.
    if (!(await stat(path)).isFile()) throw new ApplicationError(422, "invalid-image", regularFileRequired);
    signal.throwIfAborted();
    const bytes = await readBounded(path, MAX_IMAGE_BYTES);
    return this.save("tool", bytes, () => signal.throwIfAborted());
  }

  async save(source: Source, bytes: Buffer, checkActive: () => void): Promise<ImageInfo> {
    checkActive();
    const { data, info } = await convert(bytes);
    const id = imageId(source, data);
    const directory = join(this.#root, source);
    const staged = join(directory, `.${randomUUID()}.tmp`);
    checkActive();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(staged, data, { flag: "wx", mode: 0o600 });
      // No await between rechecking ownership and publishing the finished file.
      checkActive();
      renameSync(staged, join(directory, `${id}.webp`));
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    return { id, mimeType: "image/webp", width: info.width, height: info.height, byteSize: data.length };
  }

  async historyBytes(id: string): Promise<Buffer | undefined> {
    try { return (await this.read(id)).bytes; }
    catch (error) {
      if (imageFileErrorMessage(error) !== undefined) return;
      throw error;
    }
  }

  async read(imageIdInput: string): Promise<{ info: ImageInfo; bytes: Buffer }> {
    const id = ImageIdSchema.parse(imageIdInput);
    const source = id.startsWith("user_") ? "user" : "tool";
    const path = join(this.#root, source, `${id}.webp`);
    const bytes = await readBounded(path, maxEdge * maxEdge * 4 + 1024).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new ApplicationError(404, "image-not-found", "图片不存在。");
      }
      throw error;
    });
    if (imageId(source, bytes) !== id) throw invalid();
    const { width, height } = await sharp(bytes).metadata().catch(() => { throw invalid(); });
    return { info: { id, width, height, byteSize: bytes.length, mimeType: "image/webp" }, bytes };
  }
}
