import { ImageIdSchema } from "../api/contracts.ts";
import { imageFileErrorMessage, type FileImageStore } from "../storage/index.ts";
import { registerViewImageTool } from "../tools/index.ts";

export function backendViewImage(images: Pick<FileImageStore, "snapshot" | "read">) {
  return registerViewImageTool(async (source, signal) => {
    try {
      const id = "path" in source
        ? (await images.snapshot(source.path, signal)).id
        : ImageIdSchema.safeParse(source.image_id).data;
      if (!id) return { error: "图片 ID 格式无效，请使用历史消息中的完整 ID。" };
      signal.throwIfAborted();
      return await images.read(id);
    } catch (error) {
      signal.throwIfAborted();
      const message = imageFileErrorMessage(error);
      if (message !== undefined) return { error: message };
      throw error;
    }
  });
}
