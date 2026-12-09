import { z } from "zod";

const maxMessageTextKiB = 256;
export const MAX_MESSAGE_TEXT_BYTES = maxMessageTextKiB * 1024;
const encoder = new TextEncoder();

export const MessageTextSchema = z.string().trim().min(1, "请输入消息正文。").refine(
  text => text.length <= MAX_MESSAGE_TEXT_BYTES && encoder.encode(text).byteLength <= MAX_MESSAGE_TEXT_BYTES,
  `消息正文最多为 ${maxMessageTextKiB} KiB（UTF-8）。`,
);
