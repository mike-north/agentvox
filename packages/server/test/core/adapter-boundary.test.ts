/** Core coordinates delivery through the agent port, independent of concrete platforms. */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

function concreteAdapterImports(src: string): string[] {
  const files = new Set(readdirSync(src, { recursive: true, encoding: "utf8" }));
  const pending = [...files].filter((file) => /^core[/\\].*\.[cm]?ts$/.test(file))
    .map((file) => ({ file, chain: [file] }));
  const visited = new Set<string>();
  const violations: string[] = [];
  for (const { file, chain } of pending) {
    if (visited.has(file)) continue;
    visited.add(file);
    const sourcePath = join(src, file);
    const source = readFileSync(sourcePath, "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const { resolvedModule } = ts.resolveModuleName(fileName, sourcePath, {
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
      }, ts.sys, undefined, undefined, ts.ModuleKind.ESNext);
      if (resolvedModule === undefined) continue;
      const target = relative(src, resolvedModule.resolvedFileName);
      if (!files.has(target)) continue;
      const nextChain = [...chain, target];
      if (/^(claude|shell)[/\\]/.test(target)) {
        violations.push(nextChain.join(" -> ").replaceAll("\\", "/"));
      } else {
        pending.push({ file: target, chain: nextChain });
      }
    }
  }
  return violations;
}

it("keeps concrete agent imports out of the core dependency graph", () => {
  expect(concreteAdapterImports(fileURLToPath(new URL("../../src/", import.meta.url)))).toEqual([]);
});

it.each(["events.ts", "events.d.ts"])("reports the chain through a shared type-only re-export in %s", (sharedFile) => {
  const src = mkdtempSync(join(tmpdir(), "adapter-boundary-"));
  mkdirSync(join(src, "core"));
  mkdirSync(join(src, "shared"));
  mkdirSync(join(src, "claude"));
  writeFileSync(join(src, "core", "router.ts"), 'import type { Hook } from "../shared/events.js";');
  writeFileSync(join(src, "shared", sharedFile), 'export type { Hook } from "../claude/hook.js";');
  writeFileSync(join(src, "claude", "hook.ts"), 'export type Hook = "stop";');

  expect(concreteAdapterImports(src)).toEqual([`core/router.ts -> shared/${sharedFile} -> claude/hook.ts`]);
});
