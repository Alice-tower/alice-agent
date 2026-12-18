import { MessageImagesSchema, UserMessagePrefixSchema, type ImageInfo, type UserMessagePrefix } from "../api/contracts.ts";
import { formatUserMessage } from "../context/index.ts";

// Text-only rows keep their original prefix JSON (or NULL).
const payload = UserMessagePrefixSchema.extend({ images: MessageImagesSchema.optional() });
const hasPrefix = (prefix: UserMessagePrefix) => prefix.temporary.length > 0 || prefix.permanent.length > 0;

export function encodeInput(prefix?: UserMessagePrefix, images?: ImageInfo[]) {
  const parsed = payload.parse({ ...(prefix ?? { temporary: [], permanent: [] }), images });
  return hasPrefix(parsed) || images ? JSON.stringify(parsed) : null;
}

export function decodeInput(value: string | null): { userPrefix?: UserMessagePrefix; images?: ImageInfo[] } {
  if (value === null) return {};
  const { images, ...prefix } = payload.parse(JSON.parse(value));
  return { ...(hasPrefix(prefix) && { userPrefix: prefix }), ...(images && { images }) };
}

export function historyInput(text: string, value: string | null) {
  const { images, userPrefix } = decodeInput(value);
  const placeholders = images?.map(image => `[历史图片 ${image.id}，${image.width}×${image.height}，内容已省略]`) ?? [];
  const permanent = userPrefix?.permanent ?? [];
  return {
    content: formatUserMessage([text, ...placeholders].filter(Boolean).join("\n"), permanent),
    attachment: images && { images, text: formatUserMessage(text, permanent) },
  };
}

export function inputPreview(text: string, limit: number) {
  return text.slice(0, limit).toWellFormed() || "[图片]";
}
