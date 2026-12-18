import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { ContextProfile } from "../../src/context/index.ts";
import { FileContextProfileStore } from "../../src/storage/index.ts";

async function profilePath(t: TestContext): Promise<string> {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/context-profiles-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return resolve(directory, "context-profiles.json");
}

test("context profile storage reads legacy entries and saves typed version 3 selections", async t => {
  const path = await profilePath(t);
  const store = new FileContextProfileStore(path);
  assert.equal(await store.load(), undefined);

  const session = { usage: "session-chat" as const, ruleIds: [], toolIds: [] };
  const persistent = { usage: "persistent-chat" as const, ruleIds: ["rule.history"], toolIds: ["tool.backend-time"] };
  const mixed = JSON.stringify([session, { ...persistent, version: 1 }]);
  await writeFile(path, mixed);
  assert.deepEqual(await store.load(), JSON.parse(mixed));
  assert.equal(await readFile(path, "utf8"), mixed);

  const selections: ContextProfile[] = [
    { usage: session.usage, history: { enabled: false, userImages: 2, toolImages: "placeholder" }, items: { "rule.limit": 0 } },
    { usage: persistent.usage, history: { enabled: true, userImages: "all", toolImages: 3 }, items: { "rule.note": "notes", "tool.backend-time": false } },
  ];
  await store.save(selections);
  const expected = selections.map(selection => ({ ...selection, version: 3 }));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
  assert.deepEqual(await new FileContextProfileStore(path).load(), expected);
});

test("context profile storage rejects unknown versions and preserves the file", async t => {
  const path = await profilePath(t);
  const unsupported = JSON.stringify([{ usage: "session-chat", items: {}, version: 4 }]);
  await writeFile(path, unsupported);

  await assert.rejects(new FileContextProfileStore(path).load(), { name: "ZodError" });
  assert.equal(await readFile(path, "utf8"), unsupported);
});
