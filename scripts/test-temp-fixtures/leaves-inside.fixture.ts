/** Leaves a directory under `os.tmpdir()` and never removes it: the scope's root is the cleanup. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

it("leaves a directory under the scoped temp directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixture-inside-"));
  writeFileSync(join(process.env["FIXTURE_REPORT"] ?? "/dev/null"), dir);
});
