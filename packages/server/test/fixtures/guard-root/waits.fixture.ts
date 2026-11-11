/** Announces that the run is up, then stays in a test until the run is interrupted. */
import { writeFileSync } from "node:fs";
import { it } from "vitest";

it("waits to be interrupted", async () => {
  writeFileSync(process.env["FIXTURE_READY"] ?? "", "up");
  await new Promise((resolve) => setTimeout(resolve, 120_000));
}, 130_000);
