/** Leaves a directory outside the scoped root (under `FIXTURE_OUTSIDE_PARENT`) and never removes it. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";

it("leaves a directory where the scope's root cannot reap it", () => {
  const dir = mkdtempSync(join(process.env["FIXTURE_OUTSIDE_PARENT"] ?? "", "fixture-outside-"));
  writeFileSync(process.env["FIXTURE_REPORT"] ?? "/dev/null", dir);
});
