import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const rowSchema = z.object({ id: z.int().positive(), payload_json: z.string().nullable(), source_json: z.string() });
const v10SourceSchema = z.object({
  planName: z.string().trim().min(1).max(120),
  scheduledAt: z.int().min(0).max(8_640_000_000_000_000),
  retryOfRunId: z.uuid().nullable(),
});
const v10PartSchema = z.strictObject({
  ruleId: z.string(), position: z.int().nonnegative(), data: z.record(z.string(), z.json()),
});
const v10PrefixSchema = z.strictObject({ temporary: z.array(v10PartSchema), permanent: z.array(v10PartSchema) });

// Version 10 prepended the source at render time. Save the same data and order in the permanent snapshot.
export function migrateScheduledInputSource(db: DatabaseSync): void {
  const shift = (part: z.infer<typeof v10PartSchema>) => ({ ...part, position: part.position + 1 });
  for (const table of ["session_chat_events", "persistent_chat_events"]) {
    const select = db.prepare(`
      SELECT id, payload_json, json_extract(extra_json, '$.scheduledTask') AS source_json
      FROM ${table}
      WHERE id > ? AND id = run_id AND kind = 'user_message' AND json_type(extra_json, '$.scheduledTask') = 'object'
      ORDER BY id LIMIT 100
    `);
    const update = db.prepare(`UPDATE ${table} SET payload_json = ? WHERE id = ?`);
    let after = 0;
    while (true) {
      const rows = select.all(after);
      if (!rows.length) break;
      for (const row of rows) {
        const { id, payload_json, source_json } = rowSchema.parse(row);
        const { planName, scheduledAt, retryOfRunId } = v10SourceSchema.parse(JSON.parse(source_json));
        const prefix = payload_json === null ? { temporary: [], permanent: [] } : v10PrefixSchema.parse(JSON.parse(payload_json));
        const source = {
          ruleId: "rule.input-source", position: 0,
          data: { scheduledTask: { planName, scheduledAt: new Date(scheduledAt).toISOString(), retry: retryOfRunId !== null } },
        };
        const payload = { temporary: prefix.temporary.map(shift), permanent: [source, ...prefix.permanent.map(shift)] };
        update.run(JSON.stringify(payload), id);
        after = id;
      }
    }
  }
}
