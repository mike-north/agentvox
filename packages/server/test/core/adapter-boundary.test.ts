/** Core coordinates delivery through the agent port, independent of concrete platforms. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps concrete agent imports out of core", () => {
  const core = fileURLToPath(new URL("../../src/core/", import.meta.url));
  const violations = readdirSync(core, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => ts.preProcessFile(readFileSync(join(core, file), "utf8"), true, true).importedFiles
      .filter(({ fileName }) => fileName.split("/").some((part) => part === "claude" || part === "shell"))
      .map(({ fileName }) => file + " imports " + fileName));
  expect(violations).toEqual([]);
});
