/**
 * What the person at the terminal sees when the bucket accepts a request and never answers it:
 * `vox link`, against a real bridge whose mailbox store never finishes the page upload, reports
 * the bucket by name within the store call bound, rather than waiting out its own request timeout
 * with no reason.
 *
 * Runs the real bridge, the real `remoteLink.mint` command route and the client `vox link` uses,
 * over the in-memory store with its writes held forever, on an ephemeral loopback port. It takes
 * the bound's real five seconds.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md ("Bridge configuration")
 */
import { afterEach, describe, expect, it } from "vitest";
import { mintLink } from "../../src/link-command.js";
import { STORE_CALL_TIMEOUT_MS } from "../../src/mailbox/mailbox.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import type { AgentVoxServer } from "../../src/server.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS } from "./fake-phone.js";
import { fakeStore } from "./fake-store.js";

const servers: AgentVoxServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe("vox link when the bucket never answers (unbounded store call bug)", () => {
  it(
    "fails within the store call bound, naming the bucket as the reason",
    async () => {
      const fake = fakeStore();
      const store: MailboxStore = { ...fake.store, putObject: () => new Promise<void>(() => undefined) };
      const { server, port } = await startBridge(0, { mailbox: { store, timings: FAST_MAILBOX_TIMINGS } });
      servers.push(server);

      const started = performance.now();
      const outcome = await mintLink(port, null);
      const elapsed = performance.now() - started;

      expect(outcome).toEqual({
        code: 1,
        stdout: "",
        stderr: "vox: minting the link failed: the bucket did not answer a write within 5 s\n",
      });
      expect(elapsed).toBeGreaterThanOrEqual(STORE_CALL_TIMEOUT_MS - 50);
      expect(elapsed).toBeLessThan(STORE_CALL_TIMEOUT_MS + 2000);
    },
    STORE_CALL_TIMEOUT_MS * 3,
  );
});
