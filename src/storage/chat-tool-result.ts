import { z } from "zod";
import { ImageInfoSchema, type ImageInfo } from "../api/contracts.ts";

const payload = z.strictObject({ image: ImageInfoSchema });
type ResultRow = { text: string | null; payload_json: string | null };

export function encodeToolImage(image?: ImageInfo) {
  return image ? JSON.stringify(payload.parse({ image })) : null;
}

export function decodeToolResult(row: ResultRow): { output: string; image?: ImageInfo } {
  const output = row.text ?? row.payload_json ?? "";
  if (row.text === null || row.payload_json === null) return { output };
  return { output, ...payload.parse(JSON.parse(row.payload_json)) };
}

export function historyToolResult(row: ResultRow) {
  const { output, image } = decodeToolResult(row);
  return {
    content: image ? `${output}\n[历史工具图片内容已省略，如有需要可按以上 ID 重新查看]` : output,
    attachment: image && { images: [image], text: output },
  };
}
