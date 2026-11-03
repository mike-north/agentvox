/**
 * The workspace's package boundaries, checked from source.
 *
 * Two rules from the architecture design ("Packages"):
 *
 *  - **The dependency rule.** Each workspace package may import only the packages its row in
 *    `PACKAGE_RULES` allows: `@agtvox/contracts` imports only zod, and `agentvox`, the one
 *    composition root, imports anything. Until the server is split into its own packages, the
 *    root and everything but `contracts` are one package, so the rule binds only `contracts` and
 *    the server's use of it; each later package adds a row.
 *  - **Publish-ready boundaries.** Internal packages are bundled into `agentvox` today but must
 *    stay publishable: one entry point, no deep imports into another workspace package, and
 *    `contracts` depends on zod alone.
 *
 * Node's globals need no import, so the import reader cannot see them; the workspace eslint
 * config's `no-restricted-globals` keeps them out of `contracts`, and this file checks that rule
 * fires where it should and nowhere else.
 *
 * Imports are read with TypeScript's own pre-processor, which finds static imports, re-exports,
 * type-only imports and dynamic `import()` calls, and ignores comments and strings.
 *
 * @see https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API (preProcessFile)
 * @see https://nodejs.org/api/packages.html#subpath-exports
 * @see https://eslint.org/docs/latest/rules/no-restricted-globals
 * @see https://nodejs.org/api/globals.html
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getPackages, type Package } from "@manypkg/get-packages";
import { ESLint } from "eslint";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

/** Which packages each workspace package may import. `"*"` marks the composition root. */
const PACKAGE_RULES: Readonly<Record<string, { readonly mayImport: readonly string[] }>> = {
  "@agtvox/contracts": { mayImport: ["zod"] },
  agentvox: { mayImport: ["*"] },
};

const ROOT = resolve(import.meta.dirname, "..");
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
/** Directories that hold no hand-written source: installs, build output, the bundled page, local state. */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "public", "coverage"]);

/**
 * Every name `@agtvox/contracts` exports from its entry point, types included (a runtime import
 * would see only values), read through the TypeScript checker from source.
 */
function contractsExportNames(): string[] {
  const entry = join(ROOT, "packages/contracts/src/index.ts");
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    types: [],
  });
  const source = program.getSourceFile(entry);
  const checker = program.getTypeChecker();
  const moduleSymbol = source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) throw new Error(`cannot read the exports of ${entry}`);
  return checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.getName());
}

/**
 * The exported types of `@agtvox/contracts` that have a function-typed member (a method or a
 * callback property), as `Type.member`, read through the TypeScript checker. A function-typed
 * member is a live port or a callback, not data that could cross a wire.
 */
function contractsFunctionMembers(): string[] {
  const entry = join(ROOT, "packages/contracts/src/index.ts");
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    types: [],
  });
  const source = program.getSourceFile(entry);
  const checker = program.getTypeChecker();
  const moduleSymbol = source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) throw new Error(`cannot read the exports of ${entry}`);
  const found: string[] = [];
  const visit = (type: ts.Type, path: string, seen: Set<ts.Type>): void => {
    if (seen.has(type)) return;
    seen.add(type);
    if (type.isUnionOrIntersection()) {
      for (const part of type.types) visit(part, path, seen);
      return;
    }
    // Primitives and literals carry the apparent members of their wrappers; arrays and tuples
    // carry Array's methods. Neither is a member the contract declared: read the element types.
    if (!(type.flags & ts.TypeFlags.Object)) return;
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      for (const arg of checker.getTypeArguments(type as ts.TypeReference)) visit(arg, `${path}[]`, seen);
      return;
    }
    for (const prop of checker.getPropertiesOfType(type)) {
      const decl = prop.valueDeclaration ?? prop.declarations?.[0];
      if (decl === undefined) continue;
      const propType = checker.getTypeOfSymbolAtLocation(prop, decl);
      const here = `${path}.${prop.getName()}`;
      if (propType.getCallSignatures().length > 0) found.push(here);
      else visit(propType, here, seen);
    }
  };
  for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    if (!(resolved.flags & ts.SymbolFlags.Type)) continue; // values (zod schemas) legitimately have methods
    visit(checker.getDeclaredTypeOfSymbol(resolved), symbol.getName(), new Set());
  }
  return found;
}

/** Every source file under `dir`, skipping build output, installs and dot-directories. */
function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(".d.ts")) files.push(path);
  }
  return files;
}

/** The module specifiers a source file imports, re-exports or dynamically imports. */
export function importSpecifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((f) => f.fileName);
}

/** The package a bare specifier names (`@scope/name/sub` → `@scope/name`), or null for a relative one. */
export function packageOf(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

describe("the boundary test's import reader", () => {
  it("finds static, type-only, re-exported and dynamic imports, but not ones in comments", () => {
    const source = [
      'import { a } from "zod";',
      'import type { B } from "@agtvox/contracts";',
      'export { c } from "./c.js";',
      'const d = await import("node:fs");',
      '// import { e } from "not-imported";',
      '/* import("also-not-imported") */',
    ].join("\n");
    expect(importSpecifiers(source)).toEqual(["zod", "@agtvox/contracts", "./c.js", "node:fs"]);
  });

  it("names the package behind a specifier", () => {
    expect(packageOf("zod")).toBe("zod");
    expect(packageOf("zod/v4")).toBe("zod");
    expect(packageOf("@agtvox/contracts/tools")).toBe("@agtvox/contracts");
    expect(packageOf("node:fs")).toBe("node:fs");
    expect(packageOf("./tools.js")).toBeNull();
  });
});

describe("workspace package boundaries", () => {
  let packages: Package[];
  const byName = (name: string): Package | undefined => packages.find((p) => p.packageJson.name === name);

  beforeAll(async () => {
    packages = (await getPackages(ROOT)).packages;
  });

  it("has a rule for every workspace package with a src/ directory, and a package for every rule", () => {
    const withSource = packages.filter((p) => isDirectory(join(p.dir, "src"))).map((p) => p.packageJson.name);
    expect(withSource.filter((name) => !(name in PACKAGE_RULES))).toEqual([]);
    expect(Object.keys(PACKAGE_RULES).filter((name) => byName(name) === undefined)).toEqual([]);
  });

  it.each(Object.entries(PACKAGE_RULES))("%s imports only the packages its rule allows", (name, rule) => {
    const pkg = byName(name);
    expect(pkg, `workspace package ${name}`).toBeDefined();
    if (pkg === undefined || rule.mayImport.includes("*")) return;
    const violations: string[] = [];
    for (const file of sourceFiles(join(pkg.dir, "src"))) {
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        const imported = packageOf(spec);
        if (imported !== null && !rule.mayImport.includes(imported)) violations.push(`${relative(ROOT, file)}: ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("never imports a workspace package by a subpath, from any file", () => {
    const names = packages.map((p) => p.packageJson.name);
    const files = [...packages.flatMap((p) => sourceFiles(p.dir)), ...sourceFiles(join(ROOT, "scripts"))];
    const deep: string[] = [];
    for (const file of files) {
      for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
        if (names.some((name) => spec.startsWith(`${name}/`))) deep.push(`${relative(ROOT, file)}: ${spec}`);
      }
    }
    expect(deep).toEqual([]);
  });

  // Only data is a contract. `ClaudeEvent` carries a live callback (its permission request's
  // `resolve`) and names one agent, so it stays in the server's Claude Code adapter.
  it("exports no ClaudeEvent from @agtvox/contracts, which holds only data", () => {
    const names = contractsExportNames();
    expect(names).toContain("SpokenRequest");
    expect(names).not.toContain("ClaudeEvent");
  });

  // The live port (methods, a subscription) belongs to the bridge; contracts own the data that
  // crosses to it.
  it("exports the agent data (AgentEvent, its schema) but not the live AgentAdapter port", () => {
    const names = contractsExportNames();
    expect(names).toContain("AgentEvent");
    expect(names).toContain("agentEventSchema");
    expect(names).not.toContain("AgentAdapter");
    expect(names).not.toContain("AgentEventSource");
  });

  it("exports no type with a function-typed member", () => {
    expect(contractsFunctionMembers()).toEqual([]);
  });

  it("keeps @agtvox/contracts publish-ready: zod as its only dependency and one entry point", () => {
    const pkg = byName("@agtvox/contracts");
    expect(pkg).toBeDefined();
    const json = pkg?.packageJson as { dependencies?: Record<string, string>; exports?: Record<string, unknown> } | undefined;
    expect(Object.keys(json?.dependencies ?? {})).toEqual(["zod"]);
    expect(Object.keys(json?.exports ?? {})).toEqual(["."]);
  });
});

describe("Node globals in @agtvox/contracts", () => {
  /** Each Node-only global the rule forbids, one per line, so a report's line names its global. */
  const NODE_ONLY_GLOBALS = ["Buffer", "process", "require", "module", "__dirname", "__filename", "global", "setImmediate"];
  const source = NODE_ONLY_GLOBALS.map((name, i) => `export const use${String(i)} = ${name};`).join("\n") + "\n";

  /** Lines where `no-restricted-globals` reports when `source` is linted as the file at `path`. */
  async function restrictedGlobalLines(path: string): Promise<number[]> {
    const [result] = await new ESLint({ cwd: ROOT }).lintText(source, { filePath: join(ROOT, path) });
    return (result?.messages ?? []).filter((m) => m.ruleId === "no-restricted-globals").map((m) => m.line);
  }

  it("are each reported in contracts source", async () => {
    expect(await restrictedGlobalLines("packages/contracts/src/tools.ts")).toEqual(NODE_ONLY_GLOBALS.map((_, i) => i + 1));
  }, 30_000);

  it("are allowed in the server, which runs only on Node", async () => {
    expect(await restrictedGlobalLines("packages/server/src/config.ts")).toEqual([]);
  }, 30_000);
});
