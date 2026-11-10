/**
 * Runs before every test file: stops the processes a test owns (see `owned-children.ts`) after
 * each test, whether it passed, failed or timed out, and whenever the worker itself stops, so no
 * bridge a test started outlives the run.
 *
 * A bridge the test started without registering it is a teardown bug waiting for a timeout: it
 * is stopped too, and the test fails, naming the fix.
 */
import { afterEach } from "vitest";
import { installWorkerReaper, reapOwnedChildren, stopUnownedBridges } from "./owned-children.js";

installWorkerReaper();

afterEach(async () => {
  await reapOwnedChildren();
  const unowned = stopUnownedBridges();
  if (unowned.length > 0) {
    throw new Error(
      `This test left a vox start bridge running that it never registered (pid ${unowned.join(", ")}); ` +
        "it has been stopped. Wrap the spawn in own() from test/support/owned-children.ts.",
    );
  }
});
