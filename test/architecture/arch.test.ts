import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readModuleReferences } from "../../scripts/arch-imports.ts";
import {
  analyzeArchitecture,
  formatReport,
  MODULE_SPECS,
  type ModuleSpec,
} from "../../scripts/arch.ts";

const buildConfig = fileURLToPath(new URL("../../tsconfig.json", import.meta.url));

async function writeWorkspace(files: Record<string, string>): Promise<string> {
  const root = resolve("tmp/arch-tests", randomUUID());
  await mkdir(resolve(root, "src"), { recursive: true });
  await writeFile(resolve(root, "tsconfig.json"), JSON.stringify({
    extends: buildConfig,
    compilerOptions: { rootDir: "./src" },
    include: ["src/**/*.ts"],
  }));
  for (const [relPath, content] of Object.entries(files)) {
    const target = resolve(root, relPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return root;
}

test("current repository passes all architecture boundary checks and reports module metrics", async () => {
  const result = await analyzeArchitecture();
  assert.deepEqual(result.violations, []);
  assert.equal(result.totals.moduleCount, Object.keys(MODULE_SPECS).length);
  assert.ok(result.totals.fileCount > 0);
  assert.ok(result.totals.lines > 0);
  const report = formatReport(result);
  assert.match(report, /边界校验通过 \(0 违规\)/);
});

test("uses TypeScript syntax to distinguish runtime imports, type references, and literal text", async t => {
  const source = [
    "// import '../forbidden/internal.ts';",
    "/* export * from '../also-ignored/index.ts'; */",
    "const text = \"import '../fake/index.ts'\";",
    "const tpl = `prefix ${1 + 2} import '../fake2/index.ts'`;",
    "if (true) /import('electron')/.test('text');",
    "import type { Alpha } from '../alpha/index.ts';",
    "import { type Beta, type Gamma as G } from '../beta/index.ts';",
    "import { type as runtimeValue } from '../gamma/index.ts';",
    "import { realFn, type Delta } from '../delta/index.ts';",
    "export type * from '../epsilon/index.ts';",
    "export { type Epsilon } from '../epsilon/index.ts';",
    "type Ref = import('../zeta/index.ts').ZetaShape;",
    "type ModuleRef = typeof import('../zeta/index.ts');",
    "const mod = await import('../eta/index.ts');",
    "const typeOfModule = typeof import('../eta/index.ts');",
    "const constructor = import('../eta/index.ts').constructor;",
    "const options = await import('../eta/index.ts', {});",
    "const literal = await import(`../eta/index.ts`);",
    "const bad = await import(dynamicSpecifier);",
  ].join("\n");

  const root = await writeWorkspace({ "src/runs/index.ts": source });
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = resolve(root, "src/runs/index.ts");
  const parsed = readModuleReferences(root, new Set([path])).get(path);
  assert.ok(parsed);
  assert.deepEqual(parsed.imports, [
    { specifier: "../alpha/index.ts", typeOnly: true, line: 6 },
    { specifier: "../beta/index.ts", typeOnly: false, line: 7 },
    { specifier: "../gamma/index.ts", typeOnly: false, line: 8 },
    { specifier: "../delta/index.ts", typeOnly: false, line: 9 },
    { specifier: "../epsilon/index.ts", typeOnly: true, line: 10 },
    { specifier: "../epsilon/index.ts", typeOnly: false, line: 11 },
    { specifier: "../zeta/index.ts", typeOnly: true, line: 12 },
    { specifier: "../zeta/index.ts", typeOnly: true, line: 13 },
    ...[14, 15, 16, 17, 18].map(line => ({ specifier: "../eta/index.ts", typeOnly: false, line })),
  ]);
  assert.deepEqual(parsed.nonLiteralDynamicImports, [19]);
});

test("checks TypeScript build dependencies and JavaScript modules usable by the desktop bundler", async t => {
  const specs: Record<string, ModuleSpec> = {
    desktop: { layer: "client", publicEntries: [], allowValueDeps: [], allowTypeDeps: [] },
    runs: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: ["storage"] },
    storage: { layer: "infra", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
  };
  const root = await writeWorkspace({
    "src/desktop/renderer.ts": [
      "import './renderer-helper.mjs';",
      "import './.support/helper.js';",
      "import './.renderer-helper.cjs';",
    ].join("\n"),
    "src/desktop/renderer-helper.mjs": "import 'electron';",
    "src/desktop/.support/helper.js": "import 'electron';",
    "src/desktop/.renderer-helper.cjs": "require('electron');",
    "src/desktop/.DS_Store": "ignored",
    "src/desktop/.support/metadata.json": "{}",
    "src/runs/index.ts": [
      "import './.support/helper.mts';",
      "import './helper.cjs';",
      "import type { Store } from '../storage/index.ts';",
      "import { type Store as StoreRef } from '../storage/index.ts';",
      "const moduleKind = typeof import('../storage/index.ts');",
    ].join("\n"),
    "src/runs/.support/helper.mts": "import '../../storage/index.ts';",
    "src/runs/helper.cts": "import store = require('../storage/index.ts'); export { store };",
    "src/storage/index.ts": "export type Store = string;",
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await analyzeArchitecture(root, specs);
  assert.equal(result.modules.find(m => m.name === "desktop")?.fileCount, 4);
  assert.deepEqual(result.violations.map(({ file, line, kind }) => [file, line, kind]), [
    ["src/desktop/.renderer-helper.cjs", 1, "package-leak"],
    ["src/desktop/.support/helper.js", 1, "package-leak"],
    ["src/desktop/renderer-helper.mjs", 1, "package-leak"],
    ["src/runs/.support/helper.mts", 1, "value-import-on-type-port"],
    ["src/runs/helper.cts", 1, "value-import-on-type-port"],
    ["src/runs/index.ts", 4, "value-import-on-type-port"],
    ["src/runs/index.ts", 5, "value-import-on-type-port"],
  ]);
});

test("recognizes matching build extensions without allowing private JavaScript entry points", async t => {
  const specs: Record<string, ModuleSpec> = {
    api: { layer: "contract", publicEntries: ["contracts.ts", "esm.mts", "common.cts", "published.ts"], allowValueDeps: [], allowTypeDeps: [] },
    runs: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: ["api"], allowTypeDeps: [] },
  };
  const root = await writeWorkspace({
    "src/api/contracts.ts": "export {};",
    "src/api/esm.mts": "export {};",
    "src/api/common.cts": "export {};",
    "src/api/published.ts": "export {};",
    "src/api/published.js": "export {};",
    "src/runs/index.ts": [
      "import '../api/contracts.js';",
      "import '../api/esm.mjs';",
      "import '../api/common.cjs';",
      "import '../api/contracts.mjs';",
      "import '../api/published.js';",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await analyzeArchitecture(root, specs);
  assert.deepEqual(result.violations.map(({ line, kind }) => [line, kind]), [[4, "internal-import"], [5, "internal-import"]]);
});

test("reports actual dependencies and cycles through internal and closed module references", async t => {
  const specs: Record<string, ModuleSpec> = {
    desktop: { layer: "client", publicEntries: [], allowValueDeps: ["api", "runs"], allowTypeDeps: [] },
    api: { layer: "contract", publicEntries: ["contracts.ts"], allowValueDeps: [], allowTypeDeps: [] },
    provider: { layer: "core", publicEntries: ["index.ts"], allowValueDeps: ["api", "runs"], allowTypeDeps: [] },
    runs: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: ["api", "provider"], allowTypeDeps: ["storage", "tools"] },
    storage: { layer: "infra", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
    tools: { layer: "core", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
  };
  const root = await writeWorkspace({
    "src/desktop/renderer.ts": "import '../api/contracts.ts'; import '../runs/index.ts';",
    "src/api/contracts.ts": "export {};",
    "src/api/internal.ts": "export type Internal = string;",
    "src/provider/index.ts": "export type Model = string;",
    "src/provider/internal.ts": "import '../runs/index.ts';",
    "src/runs/index.ts": [
      "import type { Model } from '../provider/index.ts';",
      "import '../provider/internal.ts';",
      "export type { Model } from '../provider/index.ts';",
      "import '../desktop/renderer.ts';",
      "import type { Internal } from '../api/internal.ts';",
      "import type { Store } from '../storage/index.ts';",
      "import type { Tool } from '../tools/index.ts';",
      "import '../rogue/index.ts';",
    ].join("\n"),
    "src/storage/index.ts": "export type Store = string;",
    "src/tools/index.ts": "export type Tool = string;",
    "src/rogue/index.ts": "export {};",
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await analyzeArchitecture(root, specs);
  assert.deepEqual(result.violations.map(({ kind, line }) => [kind, line]), [
    ["unregistered-module", undefined],
    ["internal-import", 2],
    ["import-closed-module", 4],
    ["internal-import", 5],
    ["import-unregistered-module", 8],
    ["value-cycle", undefined],
    ["value-cycle", undefined],
  ]);
  assert.deepEqual(result.violations.filter(v => v.kind === "value-cycle").map(v => v.message), [
    "检测到模块间运行时循环依赖: provider -> runs -> provider。",
    "检测到模块间运行时循环依赖: desktop -> runs -> desktop。",
  ]);
  const runs = result.modules.find(m => m.name === "runs");
  assert.ok(runs);
  assert.deepEqual(runs.valueDeps, ["desktop", "provider"]);
  assert.deepEqual(runs.typeDeps, ["api", "storage", "tools"]);
  assert.deepEqual(result.modules.map(({ name, dependents }) => [name, dependents]), [
    ["desktop", [{ name: "runs", typeOnly: false }]],
    ["api", [{ name: "desktop", typeOnly: false }, { name: "runs", typeOnly: true }]],
    ["provider", [{ name: "runs", typeOnly: false }]],
    ["runs", [{ name: "desktop", typeOnly: false }, { name: "provider", typeOnly: false }]],
    ["storage", [{ name: "runs", typeOnly: true }]],
    ["tools", [{ name: "runs", typeOnly: true }]],
  ]);
  assert.ok(result.advisories.some(a => a.kind === "high-fanout" && a.target === "src/runs"));
  assert.match(formatReport(result), /desktop, provider, api\[t\], storage\[t\], tools\[t\]/);
});

test("blocks runtime imports on type-only ports, undeclared dependencies, src escapes, and value cycles", async () => {
  const specs: Record<string, ModuleSpec> = {
    alpha: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: ["beta"], allowTypeDeps: ["storage"] },
    beta: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: ["alpha"], allowTypeDeps: [] },
    storage: { layer: "infra", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
  };
  const root = await writeWorkspace({
    "src/alpha/index.ts": [
      "import { b } from '../beta/index.ts';",
      "import { openStore } from '../storage/index.ts';",
      "import { outside } from '../../outside.ts';",
      "export const a = [b, openStore, outside];",
    ].join("\n"),
    "src/beta/index.ts": "import { a } from '../alpha/index.ts'; export const b = a;\n",
    "src/storage/index.ts": "import type { b } from '../beta/index.ts'; export const openStore = (): typeof b => 1 as never;\n",
  });
  try {
    const result = await analyzeArchitecture(root, specs);
    const kinds = result.violations.map(v => v.kind).sort();
    assert.deepEqual(kinds, ["escaped-src", "forbidden-dependency", "value-cycle", "value-import-on-type-port"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("blocks restricted package leaks across modules and renderer files while keeping advisories non-blocking", async () => {
  const specs: Record<string, ModuleSpec> = {
    desktop: { layer: "client", publicEntries: [], allowValueDeps: [], allowTypeDeps: [] },
    runs: { layer: "orchestration", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
    storage: { layer: "infra", publicEntries: ["index.ts"], allowValueDeps: [], allowTypeDeps: [] },
  };
  const bigFile = Array.from({ length: 405 }, (_, idx) => `export const line${idx} = ${idx};`).join("\n");
  const root = await writeWorkspace({
    "src/desktop/main.ts": "import { app } from 'electron'; export const mainApp = app;\n",
    "src/desktop/renderer.ts": [
      "import { ipcRenderer } from 'electron';",
      "import 'marked';",
      "import 'dompurify/dist/purify.js';",
      "import 'entities/decode';",
      bigFile,
    ].join("\n"),
    "src/runs/index.ts": [
      "import { DatabaseSync } from 'node:sqlite';",
      "import { stream } from '@earendil-works/pi-ai/api/openai-completions';",
      "import 'marked';",
      "import 'marked/bin/marked';",
      "import 'dompurify';",
      "import 'dompurify/dist/purify.js';",
      "import 'entities';",
      "import 'entities/decode';",
      "import 'marked-extra/subpath';",
      "export const leak = [DatabaseSync, stream];",
    ].join("\n"),
    "src/storage/index.ts": "import { DatabaseSync } from 'node:sqlite'; export const db = DatabaseSync;\n",
  });
  try {
    const result = await analyzeArchitecture(root, specs);
    assert.deepEqual(result.violations.map(({ file, line, kind }) => [file, line, kind]), [
      ["src/desktop/renderer.ts", 1, "package-leak"],
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(line => ["src/runs/index.ts", line, "package-leak"]),
    ]);
    assert.ok(result.advisories.some(a => a.kind === "large-file" && a.target === "src/desktop/renderer.ts"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
