import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ContextService } from "../../src/context/index.ts";
import { FileContextProfileStore, openSqliteStorage } from "../../src/storage/index.ts";
import { registerBackendTimeTool } from "../../src/tools/index.ts";
import { restoreLegacyModelRequests } from "./sqlite-fixture.ts";

const baseId = "rule.system-prompt";
const oldInstructions = "rule.tool-instructions";
const usages = ["session-chat", "persistent-chat", "scheduled-task"] as const;
const input = {
  userMessage: "问题", createdAt: 100,
  readHistory: () => ({ messages: [], runs: [] }),
  readPreviousInputAt: () => undefined,
};

test("v11 prompts migrate once, preserve per-usage choices and can all be deleted across restarts", async t => {
  await mkdir(resolve("tmp"), { recursive: true });
  const directory = await mkdtemp(resolve("tmp/system-prompts-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const path = resolve(directory, "chat.sqlite");
  const profilePath = resolve(directory, "profiles.json");
  openSqliteStorage(path).close();
  const legacy = new DatabaseSync(path);
  try {
    restoreLegacyModelRequests(legacy);
    legacy.exec(`
      ALTER TABLE context_items DROP COLUMN content;
      UPDATE context_items SET display_name = '旧名称', sort_order = 63 WHERE id = 'rule.system-prompt';
      INSERT INTO context_items VALUES ('rule.tool-instructions', 'system-prompt', 'boolean', '旧工具说明', 1);
      INSERT INTO context_items VALUES ('rule.current-time', 'system-prompt', 'boolean', '旧时间规则', 2);
      PRAGMA user_version = 11;
    `);
  } finally { legacy.close(); }
  await writeFile(profilePath, JSON.stringify(usages.map(usage => ({
    usage, version: 2, items: { [baseId]: usage !== "session-chat", [oldInstructions]: true, "tool.backend-time": true },
  }))));
  const profiles = new FileContextProfileStore(profilePath);
  const open = async () => {
    const storage = openSqliteStorage(path);
    const context = new ContextService({ catalog: storage.contextCatalog, profiles, tools: [registerBackendTimeTool()] });
    await context.initialize();
    return { context, close: storage.close };
  };
  const first = await open();
  const initial = first.context.catalog().filter(item => item.kind === "system-prompt");
  assert.deepEqual(initial, [{
    id: baseId, displayName: "旧名称", sortOrder: 63, content: "你是用户的私人助理。请用中文简洁回答。",
    kind: "system-prompt", configType: "boolean",
  }]);
  for (const usage of usages) {
    const { items } = first.context.profile(usage);
    assert.equal(items[baseId], usage !== "session-chat");
    assert.equal(Object.hasOwn(items, oldInstructions), false);
  }
  const edited = { displayName: "新名称", content: "  第一行\n第二行  " };
  first.context.editCatalogItem(baseId, edited);
  const added = first.context.createSystemPrompt({ displayName: "补充", content: "末尾\n" });
  assert.ok(added.sortOrder > 63);
  await first.context.saveProfile("scheduled-task", { items: { [added.id]: true } });
  first.close();

  const second = await open();
  for (const usage of usages) {
    const run = second.context.prepareRun({ ...input, usage });
    assert.deepEqual(run.allowedTools, ["get_backend_time"]);
    const expected = usage === "scheduled-task" ? edited.content + "\n\n" + added.content : edited.content;
    assert.deepEqual(run.messages.filter(message => message.role === "system"),
      usage === "session-chat" ? [] : [{ role: "system", content: expected }]);
    const preview = await second.context.preview({ ...input, usage, items: {}, itemId: added.id });
    assert.equal(preview.sections[0]?.text, usage === "scheduled-task" ? added.content : undefined);
  }
  second.context.deleteSystemPrompt(baseId);
  second.context.deleteSystemPrompt(added.id);
  assert.equal(second.context.catalog().some(item => item.kind === "system-prompt"), false);
  second.close();

  const third = await open();
  try {
    for (const usage of usages) {
      const run = third.context.prepareRun({ ...input, usage });
      assert.deepEqual(run.messages, [{ role: "user", content: input.userMessage }]);
      assert.deepEqual(run.allowedTools, ["get_backend_time"]);
      assert.ok(!run.assembly.rules.some(item => item.kind === "system-prompt"));
    }
    const saved = await profiles.load();
    assert.ok(saved?.every(profile => profile.version === 3 && [baseId, added.id, oldInstructions].every(id => !Object.hasOwn(profile.items, id))));
    const recreated = third.context.createSystemPrompt(edited);
    assert.notEqual(recreated.id, baseId);
    for (const usage of usages) assert.equal(third.context.profile(usage).items[recreated.id], false);
  } finally { third.close(); }
});

test("failed prompt writes leave the active catalog and enabled selections intact", async t => {
  const storage = openSqliteStorage(":memory:");
  t.after(() => storage.close());
  const catalog = storage.contextCatalog;
  const context = new ContextService({ catalog, profiles: { load: async () => undefined, save: async () => {} }, tools: [] });
  await context.initialize();
  const initial = context.catalog();
  const fail = () => { throw new Error("Write failed"); };
  t.mock.method(catalog, "insertPrompt", fail, { times: 1 });
  t.mock.method(catalog, "deletePrompt", fail, { times: 1 });
  t.mock.method(catalog, "update", fail, { times: 1 });
  const change = { displayName: "未保存", content: "正文" };
  assert.throws(() => context.createSystemPrompt(change), /Write failed/);
  assert.throws(() => context.editCatalogItem(baseId, change), /Write failed/);
  assert.throws(() => context.deleteSystemPrompt(baseId), /Write failed/);
  assert.deepEqual(context.catalog(), initial);
  for (const usage of usages) assert.equal(context.profile(usage).items[baseId], true);
});
