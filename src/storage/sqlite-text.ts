import { z } from "zod";

// Read SQLite text via BLOB so node:sqlite preserves bytes after an embedded NUL.
export const SqliteTextSchema = z.instanceof(Uint8Array).transform(bytes => Buffer.from(bytes).toString("utf8"));
