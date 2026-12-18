import { z } from "zod";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_MESSAGE_IMAGES = 10;
// Local ceiling for the whole serialized multimodal request, including history and tools.
export const MAX_IMAGE_REQUEST_BYTES = 48 * 1024 * 1024;
export const IMAGE_REQUEST_SIZE_ERROR = "含图模型请求超过 48 MiB，请减少本次图片或在组装规则中减少历史图片后重试。";
export const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;
export const ImageIdSchema = z.string().regex(/^(user|tool)_[a-f0-9]{64}$/);
export const UserImageIdsSchema = z.array(z.string().regex(/^user_[a-f0-9]{64}$/)).min(1).max(MAX_MESSAGE_IMAGES);
export const ImageInfoSchema = z.strictObject({
  id: ImageIdSchema,
  mimeType: z.literal("image/webp"),
  width: z.int().positive(),
  height: z.int().positive(),
  byteSize: z.int().positive(),
});
export const MessageImagesSchema = z.array(ImageInfoSchema).min(1).max(MAX_MESSAGE_IMAGES);
export type ImageInfo = z.infer<typeof ImageInfoSchema>;
