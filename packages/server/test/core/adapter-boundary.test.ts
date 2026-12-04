/** Core coordinates delivery through the agent port, independent of concrete platforms. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps concrete agent imports out of the core dependency graph", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const files = new Set(readdirSync(src, { recursive: true, encoding: "utf8" }));
  const pending = [...files].filter((file) => /^core[/\\].*\.ts$/.test(file));
  const visited = new Set<string>();
  const violations: string[] = [];
  for (const file of pending) {
    if (visited.has(file)) continue;
    visited.add(file);
    const source = readFileSync(join(src, file), "utf8");
    const runtime = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
    }).outputText;
    const imports = ts.preProcessFile(runtime, true, true).importedFiles;
    // Direct imports from core are checked even when they are type-only.
    if (/^core[/\\]/.test(file)) {
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (!imports.some((entry) => entry.fileName === fileName) && /(?:^|\/)(claude|shell)\//.test(fileName)) {
          violations.push(file + " imports " + fileName);
        }
      }
    }
    for (const { fileName } of imports) {
      if (!fileName.startsWith(".")) continue;
      const target = relative(src, resolve(src, dirname(file), fileName)).replace(/\.js$/, ".ts");
      if (/^(claude|shell)[/\\]/.test(target)) {
        violations.push(file + " imports " + fileName);
      } else if (files.has(target)) {
        pending.push(target);
      }
    }
  }
  expect(violations).toEqual([]);
});
