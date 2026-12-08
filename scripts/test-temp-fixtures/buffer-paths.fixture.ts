/**
 * Leaves directories created with the Buffer overloads inside the scoped root. The caller receives
 * the original result type and the scope owns removal of all three directories.
 *
 * @see https://nodejs.org/api/fs.html#fsmkdtempprefix-options-callback
 */
import { mkdtemp, mkdtempSync } from "node:fs";
import { mkdtemp as mkdtempAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

it("preserves Buffer results from the sync, callback, and promise mkdtemp APIs", async () => {
  const prefix = join(tmpdir(), "fixture-buffer-");
  expect(Buffer.isBuffer(mkdtempSync(prefix, { encoding: "buffer" }))).toBe(true);
  expect(Buffer.isBuffer(await promisify(mkdtemp)(prefix, { encoding: "buffer" }))).toBe(true);
  expect(Buffer.isBuffer(await mkdtempAsync(prefix, { encoding: "buffer" }))).toBe(true);
});
