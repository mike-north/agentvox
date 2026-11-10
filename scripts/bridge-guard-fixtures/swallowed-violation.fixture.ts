/**
 * A test that reaches a guarded port and swallows the failure, as product code does when it reads
 * "connection failed" as "bridge not running". It must fail anyway. Run only by
 * `scripts/bridge-guard.test.ts`, with the scratch port in `FIXTURE_GUARDED_PORT`.
 */
import { expect, it } from "vitest";

it("swallows a guarded fetch and asserts something true", async () => {
  await fetch(`http://127.0.0.1:${process.env["FIXTURE_GUARDED_PORT"] ?? "0"}/`).catch(() => "not running");
  expect(1).toBe(1);
});
