import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  SyntaxKind,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

interface ModuleReference {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly line: number;
}

interface ModuleReferences {
  readonly imports: readonly ModuleReference[];
  readonly nonLiteralDynamicImports: readonly number[];
}

function extractModuleReferences(source: SourceFile): ModuleReferences {
  const imports: ModuleReference[] = [];
  const nonLiteralDynamicImports: number[] = [];

  function lineOf(node: Node): number {
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  }

  function addReference(node: Node, specifier: Node | undefined, typeOnly: boolean): boolean {
    if (!specifier || (!isStringLiteral(specifier) && !isNoSubstitutionTemplateLiteral(specifier))) return false;
    imports.push({ specifier: specifier.text, typeOnly: typeOnly || source.isDeclarationFile, line: lineOf(node) });
    return true;
  }

  function visit(node: Node): void {
    if (isImportDeclaration(node)) {
      // Under verbatimModuleSyntax, an inline-only clause can emit `import {} from ...`.
      addReference(node, node.moduleSpecifier, node.importClause?.phaseModifier === SyntaxKind.TypeKeyword);
    } else if (isExportDeclaration(node)) {
      addReference(node, node.moduleSpecifier, node.isTypeOnly);
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      addReference(node, node.moduleReference.expression, node.isTypeOnly);
    } else if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) {
      addReference(node, node.argument.literal, true);
    } else if (isCallExpression(node)) {
      const specifier = node.arguments[0];
      if (node.expression.kind === SyntaxKind.ImportKeyword) {
        if (!addReference(node, specifier, false)) nonLiteralDynamicImports.push(lineOf(node));
      } else if (isIdentifier(node.expression) && node.expression.text === "require") {
        addReference(node, specifier, false);
      }
    }
    node.forEachChild(visit);
  }

  visit(source);
  return { imports, nonLiteralDynamicImports };
}

export function isModuleSourceFile(file: string): boolean {
  return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file);
}

export function readModuleReferences(rootDir: string, files: ReadonlySet<string>): Map<string, ModuleReferences> {
  const config = resolve(rootDir, "tsconfig.json");
  const srcDir = resolve(rootDir, "src");
  // The Electron bundler also accepts source files outside the TypeScript program.
  const sourceFiles = new Set([...files].filter(isModuleSourceFile));
  const api = new API({ cwd: resolve(rootDir) });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config], openFiles: [...sourceFiles] });
    try {
      const program = snapshot.getProject(config)?.program;
      if (!program) throw new Error(`无法读取 TypeScript 项目 ${config}。`);

      for (const file of program.getSourceFileNames()) {
        const path = relative(srcDir, resolve(rootDir, file));
        if (path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) {
          sourceFiles.add(resolve(srcDir, path));
        }
      }

      const references = new Map<string, ModuleReferences>();
      for (const file of sourceFiles) {
        const source = program.getSourceFile(file) ?? snapshot.getDefaultProjectForFile(file)?.program.getSourceFile(file);
        if (!source) throw new Error(`无法读取源文件 ${file} 的 TypeScript 语法树。`);
        references.set(file, extractModuleReferences(source));
      }
      return references;
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}
