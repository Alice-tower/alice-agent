import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isModuleSourceFile, readModuleReferences } from "./arch-imports.ts";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

export type ModuleLayer = "client" | "contract" | "entry" | "orchestration" | "core" | "infra";

export interface ModuleSpec {
  readonly layer: ModuleLayer;
  readonly publicEntries: readonly string[];
  readonly allowValueDeps: readonly string[];
  readonly allowTypeDeps: readonly string[];
}

export interface PackageBoundaryRule {
  readonly label: string;
  readonly match: (specifier: string) => boolean;
  readonly modules?: readonly string[];
  readonly files?: readonly string[];
}

export interface Violation {
  readonly kind:
    | "stray-src-file"
    | "unregistered-module"
    | "missing-module"
    | "missing-public-entry"
    | "dynamic-import-expression"
    | "escaped-src"
    | "import-unregistered-module"
    | "import-closed-module"
    | "internal-import"
    | "value-import-on-type-port"
    | "forbidden-dependency"
    | "package-leak"
    | "value-cycle";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface Advisory {
  readonly kind: "large-file" | "large-module" | "high-fanout" | "upward-contract-coupling";
  readonly target: string;
  readonly message: string;
}

export interface ModuleReport {
  readonly name: string;
  readonly layer: ModuleLayer;
  readonly fileCount: number;
  readonly lines: number;
  readonly largestFile: { readonly path: string; readonly lines: number };
  readonly valueDeps: readonly string[];
  readonly typeDeps: readonly string[];
  readonly dependents: readonly { readonly name: string; readonly typeOnly: boolean }[];
}

export interface ArchitectureAnalysis {
  readonly modules: readonly ModuleReport[];
  readonly totals: { readonly moduleCount: number; readonly fileCount: number; readonly lines: number };
  readonly violations: readonly Violation[];
  readonly advisories: readonly Advisory[];
}

/**
 * Source of truth for public entries and allowed module dependencies.
 * Module responsibilities and the reasons for key dependencies live in docs/architecture.md.
 */
export const MODULE_SPECS: Readonly<Record<string, ModuleSpec>> = {
  desktop: {
    layer: "client",
    publicEntries: [],
    allowValueDeps: ["api"],
    allowTypeDeps: [],
  },
  api: {
    layer: "contract",
    publicEntries: ["contracts.ts", "scheduled-tasks.ts", "application-error.ts"],
    allowValueDeps: [],
    allowTypeDeps: [],
  },
  backend: {
    layer: "entry",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api", "context", "provider", "runtime", "tools", "storage", "runs", "persistent-chat", "scheduled-tasks", "secrets"],
    allowTypeDeps: [],
  },
  runs: {
    layer: "orchestration",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api", "run-execution"],
    allowTypeDeps: ["context", "provider", "storage"],
  },
  "persistent-chat": {
    layer: "orchestration",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api", "run-execution"],
    allowTypeDeps: ["context", "provider", "storage"],
  },
  "scheduled-tasks": {
    layer: "orchestration",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api"],
    allowTypeDeps: [],
  },
  context: {
    layer: "orchestration",
    publicEntries: ["index.ts"],
    allowValueDeps: [],
    allowTypeDeps: ["api", "provider", "runtime"],
  },
  "run-execution": {
    layer: "orchestration",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api", "provider"],
    allowTypeDeps: ["runtime"],
  },
  runtime: {
    layer: "core",
    publicEntries: ["index.ts"],
    allowValueDeps: ["provider"],
    allowTypeDeps: [],
  },
  provider: {
    layer: "core",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api"],
    allowTypeDeps: [],
  },
  tools: {
    layer: "core",
    publicEntries: ["index.ts"],
    allowValueDeps: [],
    allowTypeDeps: ["runtime"],
  },
  storage: {
    layer: "infra",
    publicEntries: ["index.ts"],
    allowValueDeps: ["api", "context", "provider", "run-execution"],
    allowTypeDeps: ["runtime", "backend", "scheduled-tasks"],
  },
  secrets: {
    layer: "infra",
    publicEntries: ["index.ts"],
    allowValueDeps: [],
    allowTypeDeps: [],
  },
};

function packageOrSubpath(...packages: string[]): PackageBoundaryRule["match"] {
  return specifier => packages.some(pkg => specifier === pkg || specifier.startsWith(`${pkg}/`));
}

export const PACKAGE_BOUNDARIES: readonly PackageBoundaryRule[] = [
  { label: "Croner", match: packageOrSubpath("croner"), modules: ["scheduled-tasks"] },
  { label: "Pi Agent Core", match: packageOrSubpath("@earendil-works/pi-agent-core"), modules: ["runtime"] },
  { label: "Pi AI", match: packageOrSubpath("@earendil-works/pi-ai"), modules: ["provider", "runtime"] },
  { label: "Pi Schema", match: packageOrSubpath("@earendil-works/pi-schema"), modules: ["provider", "runtime"] },
  { label: "Pi Telemetry", match: packageOrSubpath("@earendil-works/pi-telemetry"), modules: ["provider", "runtime"] },
  { label: "图片处理", match: packageOrSubpath("sharp"), modules: ["storage"] },
  { label: "SQLite 驱动", match: pkg => pkg === "node:sqlite" || pkg === "sqlite", modules: ["storage"] },
  { label: "Electron API", match: packageOrSubpath("electron"), files: ["desktop/main.ts", "desktop/preload.ts"] },
  { label: "桌面端 Markdown 渲染库", match: packageOrSubpath("marked", "dompurify", "entities"), modules: ["desktop"] },
];

const FILE_LINE_ADVISORY = 400;
const MODULE_LINE_ADVISORY = 1500;
const MODULE_FANOUT_ADVISORY = 5;
const SOURCE_EXTENSION_BY_OUTPUT = new Map([
  [".js", ".ts"],
  [".mjs", ".mts"],
  [".cjs", ".cts"],
  [".jsx", ".tsx"],
]);

function toPosix(filePath: string): string {
  return filePath.split(sep).join(posix.sep);
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.endsWith("\n") ? lines - 1 : lines;
}

async function listFilesRecursive(dir: string, insideHiddenDir = false): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  // Explicit bundler imports can reach dot-prefixed directories and files.
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    const hidden = insideHiddenDir || entry.name.startsWith(".");
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full, hidden));
    else if (entry.isFile() && (!hidden || isModuleSourceFile(full))) files.push(full);
  }
  return files.sort();
}

function findValueCycles(valueGraph: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[] = [];
  const seenCycleKeys = new Set<string>();

  const dfs = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of valueGraph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        const cycle = stack.slice(idx);
        const minNode = [...cycle].sort()[0] ?? next;
        const minIdx = cycle.indexOf(minNode);
        const canonical = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx), minNode].join(" -> ");
        if (!seenCycleKeys.has(canonical)) {
          seenCycleKeys.add(canonical);
          cycles.push(canonical);
        }
      } else if (nextState === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of valueGraph.keys()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

interface MutableModuleAccumulator {
  name: string;
  layer: ModuleLayer;
  fileCount: number;
  lines: number;
  largestFile: { path: string; lines: number };
  valueDeps: Set<string>;
  typeDeps: Set<string>;
  dependents: Map<string, { typeOnly: boolean }>;
}

export async function analyzeArchitecture(
  rootDir: string = defaultRoot,
  specs: Readonly<Record<string, ModuleSpec>> = MODULE_SPECS,
  packageRules: readonly PackageBoundaryRule[] = PACKAGE_BOUNDARIES,
): Promise<ArchitectureAnalysis> {
  const srcDir = resolve(rootDir, "src");
  const violations: Violation[] = [];
  const advisories: Advisory[] = [];

  const topEntries = await readdir(srcDir, { withFileTypes: true });
  const actualDirs = new Set<string>();

  for (const entry of topEntries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory()) {
      violations.push({
        kind: "stray-src-file",
        file: `src/${entry.name}`,
        message: `src/ 根下不允许直接放置源文件 (${entry.name})，请归入对应模块目录。`,
      });
      continue;
    }
    actualDirs.add(entry.name);
    if (!Object.hasOwn(specs, entry.name)) {
      violations.push({
        kind: "unregistered-module",
        file: `src/${entry.name}`,
        message: `发现未登记的模块目录 "${entry.name}"；新增模块请同步更新 docs/architecture.md 与 scripts/arch.ts。`,
      });
    }
  }

  for (const name of Object.keys(specs)) {
    if (!actualDirs.has(name)) {
      violations.push({
        kind: "missing-module",
        file: `src/${name}`,
        message: `已登记的模块 "${name}" 在 src/ 下不存在；移除或改名模块请同步更新 docs/architecture.md 与 scripts/arch.ts。`,
      });
    }
  }

  const sourceFiles = new Set(await listFilesRecursive(srcDir));
  const references = readModuleReferences(rootDir, sourceFiles);
  for (const file of references.keys()) sourceFiles.add(file);

  const filesByModule = new Map<string, string[]>(Array.from(actualDirs, name => [name, []]));
  for (const file of sourceFiles) {
    const moduleName = relative(srcDir, file).split(sep)[0];
    if (moduleName) filesByModule.get(moduleName)?.push(file);
  }

  const moduleData = new Map<string, MutableModuleAccumulator>();

  for (const [name, spec] of Object.entries(specs)) {
    moduleData.set(name, {
      name,
      layer: spec.layer,
      fileCount: 0,
      lines: 0,
      largestFile: { path: "", lines: 0 },
      valueDeps: new Set(),
      typeDeps: new Set(),
      dependents: new Map(),
    });
  }

  for (const [modName, spec] of Object.entries(specs)) {
    if (!actualDirs.has(modName)) continue;
    const modDir = resolve(srcDir, modName);
    const info = moduleData.get(modName)!;

    for (const entryFile of spec.publicEntries) {
      const entryPath = resolve(modDir, entryFile);
      try {
        const entryStat = await stat(entryPath);
        if (!entryStat.isFile()) throw new Error("not a file");
      } catch {
        violations.push({
          kind: "missing-public-entry",
          file: `src/${modName}/${entryFile}`,
          message: `模块 "${modName}" 缺少声明的公共入口文件 ${entryFile}。`,
        });
      }
    }

    for (const absFile of filesByModule.get(modName) ?? []) {
      const relFromSrc = toPosix(relative(srcDir, absFile));
      const relFromRoot = `src/${relFromSrc}`;
      const content = await readFile(absFile, "utf8");
      const lines = countLines(content);

      info.fileCount++;
      info.lines += lines;
      if (lines > info.largestFile.lines) {
        info.largestFile = { path: relFromSrc, lines };
      }

      const fileReferences = references.get(absFile);
      if (!fileReferences) continue;

      if (lines >= FILE_LINE_ADVISORY) {
        advisories.push({
          kind: "large-file",
          target: relFromRoot,
          message: `${relFromRoot} (${lines} 行)：单文件体量较大，新增独立职责或子视图时建议在 ${modName} 模块内拆分文件。`,
        });
      }

      const { imports, nonLiteralDynamicImports } = fileReferences;
      for (const line of nonLiteralDynamicImports) {
        violations.push({
          kind: "dynamic-import-expression",
          file: relFromRoot,
          line,
          message: `${relFromRoot}:${line} 禁止使用非字面量的动态 import(...) 绕过模块边界静态检查。`,
        });
      }

      for (const imp of imports) {
        const { specifier, typeOnly, line } = imp;

        if (specifier.startsWith(".")) {
          const resolved = resolve(dirname(absFile), specifier);
          const relTarget = toPosix(relative(srcDir, resolved));
          if (relTarget.startsWith("../") || relTarget === "..") {
            violations.push({
              kind: "escaped-src",
              file: relFromRoot,
              line,
              message: `${relFromRoot}:${line} 通过相对路径 "${specifier}" 越过了 src/ 根目录；请通过包名或模块公共契约访问。`,
            });
            continue;
          }

          const slashIdx = relTarget.indexOf("/");
          const targetModule = slashIdx === -1 ? relTarget : relTarget.slice(0, slashIdx);
          const targetSubpath = slashIdx === -1 ? "" : relTarget.slice(slashIdx + 1);
          if (targetModule === modName) continue;

          const targetSpec = specs[targetModule];
          const targetInfo = moduleData.get(targetModule);
          if (!targetSpec || !targetInfo) {
            violations.push({
              kind: "import-unregistered-module",
              file: relFromRoot,
              line,
              message: `${relFromRoot}:${line} 引用了未登记模块 "${targetModule}" (${specifier})。`,
            });
            continue;
          }

          if (!typeOnly) {
            info.valueDeps.add(targetModule);
            info.typeDeps.delete(targetModule);
            targetInfo.dependents.set(modName, { typeOnly: false });
          } else if (!info.valueDeps.has(targetModule)) {
            info.typeDeps.add(targetModule);
            targetInfo.dependents.set(modName, { typeOnly: true });
          }

          if (targetSpec.publicEntries.length === 0) {
            violations.push({
              kind: "import-closed-module",
              file: relFromRoot,
              line,
              message: `${relFromRoot}:${line} 禁止跨模块引用客户端/封闭模块 "${targetModule}"。`,
            });
            continue;
          }
          const extension = extname(targetSubpath);
          const sourceExtension = SOURCE_EXTENSION_BY_OUTPUT.get(extension);
          const entry = sourceExtension && !sourceFiles.has(resolved)
            ? targetSubpath.slice(0, -extension.length) + sourceExtension
            : targetSubpath;
          if (!targetSpec.publicEntries.includes(entry)) {
            violations.push({
              kind: "internal-import",
              file: relFromRoot,
              line,
              message: `${relFromRoot}:${line} 跨模块直接访问了内部实现 "${targetModule}/${targetSubpath}"；只能引用公共入口: ${targetSpec.publicEntries.map(e => `${targetModule}/${e}`).join(", ")}。`,
            });
            continue;
          }

          const canValue = spec.allowValueDeps.includes(targetModule);
          const canType = canValue || spec.allowTypeDeps.includes(targetModule);

          if (!typeOnly && !canValue) {
            violations.push({
              kind: canType ? "value-import-on-type-port" : "forbidden-dependency",
              file: relFromRoot,
              line,
              message: canType
                ? `${relFromRoot}:${line} 模块 "${modName}" 对 "${targetModule}" 仅允许纯类型端口依赖 (import type)，禁止直接引入运行时实现，请经应用组装注入。`
                : `${relFromRoot}:${line} 未授权的跨模块依赖 "${modName}" -> "${targetModule}"。请检查职责边界，确需调整时更新 scripts/arch.ts 中的规则。`,
            });
          } else if (typeOnly && !canType) {
            violations.push({
              kind: "forbidden-dependency",
              file: relFromRoot,
              line,
              message: `${relFromRoot}:${line} 未授权的跨模块类型依赖 "${modName}" -> "${targetModule}"；请检查职责边界。`,
            });
          }
        } else {
          for (const rule of packageRules) {
            if (!rule.match(specifier)) continue;
            const allowedByFile = rule.files ? rule.files.includes(relFromSrc) : true;
            const allowedByModule = rule.modules ? rule.modules.includes(modName) : true;
            if (!allowedByFile || !allowedByModule) {
              const scopeDesc = rule.files
                ? `文件 [${rule.files.join(", ")}]`
                : `模块 [${(rule.modules ?? []).join(", ")}]`;
              violations.push({
                kind: "package-leak",
                file: relFromRoot,
                line,
                message: `${relFromRoot}:${line} 底层依赖 "${specifier}" (${rule.label}) 越界泄漏，仅允许在 ${scopeDesc} 内使用。`,
              });
            }
          }
        }
      }
    }
  }

  const valueGraph = new Map([...moduleData].map(([name, info]) => [name, info.valueDeps]));
  for (const cycle of findValueCycles(valueGraph)) {
    violations.push({
      kind: "value-cycle",
      file: "src/",
      message: `检测到模块间运行时循环依赖: ${cycle}。`,
    });
  }

  const modules: ModuleReport[] = [];
  let totalFiles = 0;
  let totalLines = 0;

  for (const info of moduleData.values()) {
    totalFiles += info.fileCount;
    totalLines += info.lines;

    const valueDeps = [...info.valueDeps].sort();
    const typeDeps = [...info.typeDeps].sort();
    const dependents = [...info.dependents.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, meta]) => ({ name, typeOnly: meta.typeOnly }));

    if (info.lines >= MODULE_LINE_ADVISORY) {
      advisories.push({
        kind: "large-module",
        target: `src/${info.name}`,
        message: `模块 ${info.name} 共 ${info.fileCount} 个文件 / ${info.lines} 行：后续扩展新子域时注意保持内部子模块解耦，出现独立业务生命周期时再评估拆出顶层模块。`,
      });
    }

    const fanOut = valueDeps.length + typeDeps.length;
    if (info.layer !== "entry" && fanOut >= MODULE_FANOUT_ADVISORY) {
      advisories.push({
        kind: "high-fanout",
        target: `src/${info.name}`,
        message: `模块 ${info.name} 关联了 ${fanOut} 个下游模块 (${[...valueDeps, ...typeDeps.map(d => `${d}[type]`)].join(", ")})：新增能力时避免向其集中业务规则。`,
      });
    }

    if (info.layer === "core" && (valueDeps.includes("api") || typeDeps.includes("api"))) {
      advisories.push({
        kind: "upward-contract-coupling",
        target: `src/${info.name}`,
        message: `核心层模块 ${info.name} 引用了网络层契约 api：后续扩展更多外部协议或拆分配置职责时，可考虑将协议无关的模型策略类型下沉。`,
      });
    }

    modules.push({
      name: info.name,
      layer: info.layer,
      fileCount: info.fileCount,
      lines: info.lines,
      largestFile: info.largestFile,
      valueDeps,
      typeDeps,
      dependents,
    });
  }

  return {
    modules,
    totals: { moduleCount: modules.length, fileCount: totalFiles, lines: totalLines },
    violations,
    advisories,
  };
}

function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += (ch.codePointAt(0) ?? 0) > 0x7f ? 2 : 1;
  }
  return w;
}

function padEndDisplay(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

export function formatReport(result: ArchitectureAnalysis): string {
  const { modules, totals, violations, advisories } = result;
  const out: string[] = [];
  const statusText = violations.length === 0 ? "边界校验通过 (0 违规)" : `发现 ${violations.length} 项边界违规`;
  out.push(`Alice 架构概览 — ${totals.moduleCount} 个模块 | ${totals.fileCount} 个源文件 | ${totals.lines} 行 | ${statusText}`);
  out.push("");

  const headers = ["模块", "分层", "文件/行数", "最大文件", "依赖模块 ([t]=仅类型)", "被谁依赖"] as const;
  const rows = modules.map(m => {
    const deps = [...m.valueDeps, ...m.typeDeps.map(d => `${d}[t]`)].join(", ") || "-";
    const usedBy = m.dependents.map(d => d.typeOnly ? `${d.name}[t]` : d.name).join(", ") || "-";
    const largest = m.largestFile.path
      ? `${m.largestFile.path.slice(m.name.length + 1)} (${m.largestFile.lines})`
      : "-";
    return [m.name, m.layer, `${m.fileCount} / ${m.lines}`, largest, deps, usedBy] as const;
  });

  const widths = headers.map((h, col) => {
    let max = displayWidth(h);
    for (const row of rows) {
      const cellWidth = displayWidth(row[col] ?? "");
      if (cellWidth > max) max = cellWidth;
    }
    return max;
  });

  out.push(headers.map((h, i) => i === headers.length - 1 ? h : padEndDisplay(h, widths[i] ?? 0)).join("  "));
  out.push(widths.map(w => "-".repeat(w)).join("  "));
  for (const row of rows) {
    out.push(row.map((c, i) => i === row.length - 1 ? c : padEndDisplay(c, widths[i] ?? 0)).join("  "));
  }

  if (advisories.length > 0) {
    out.push("");
    out.push(`演进观察提示 (${advisories.length} 项，仅供参考，不阻断检查)：`);
    for (const item of advisories) {
      out.push(`  - ${item.message}`);
    }
    out.push("  提示尺度：模块内文件整理可顺手完成；跨模块拆分或契约调整请在交付说明中提出方案（见 docs/architecture.md）。");
  }

  if (violations.length > 0) {
    out.push("");
    out.push(`架构边界违规 (${violations.length} 项)：`);
    for (const v of violations) {
      out.push(`  ✗ ${v.message}`);
    }
  }

  return out.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes("--check");
  const result = await analyzeArchitecture();
  if (checkOnly) {
    if (result.violations.length > 0) {
      console.error(`架构边界检查失败（共 ${result.violations.length} 项违规）：`);
      for (const v of result.violations) console.error(`  ✗ ${v.message}`);
      process.exitCode = 1;
    }
  } else {
    console.log(formatReport(result));
    if (result.violations.length > 0) process.exitCode = 1;
  }
}
