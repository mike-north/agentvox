/** Makes a directory outside the scoped root and removes it itself, which is allowed. */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";

it("cleans up after itself outside the scoped root", () => {
  const dir = mkdtempSync(join(process.env["FIXTURE_OUTSIDE_PARENT"] ?? "", "fixture-outside-"));
  rmSync(dir, { recursive: true });
});
