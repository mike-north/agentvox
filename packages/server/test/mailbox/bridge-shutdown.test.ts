/**
 * Regression for a shutdown gap: a bridge that stops while a phone holds its call, or while an
 * ended phone call's last status is still kept, must have erased that status from the bucket by
 * the time `AgentVoxServer.close()` resolves. `vox start` exits the process as soon as `close()`
 * settles, so an erasure still in flight then would never land, and the call's last state (session
 * label, directory and id) would stay readable through its status URL for hours.
 *
 * Runs the real bridge and mailbox service over the in-memory store, with the phone page's own
 * mailbox code joining the call, and a store whose erasure takes a while to land, as S3's can.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md ("End")
 * @see ../../../../docs/phone-link.md ("Security model")
 */
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import type { AgentVoxServer } from "../../src/server.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone } from "./fake-phone.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

/** The launcher that mints the link, as `vox link` does. */
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };

/** How long the slow store takes to land an erasure: well inside the bridge's wait, well past a turn. */
const SLOW_ERASE_MS = 150;

const servers: AgentVoxServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

/** The in-memory store, with every erasure (an empty overwrite) landing {@link SLOW_ERASE_MS} late. */
function slowErasingStore(fake: FakeStore): MailboxStore {
  return {
    ...fake.store,
    putObject: (key, body, type) =>
      body.byteLength === 0
        ? new Promise((resolve) => setTimeout(resolve, SLOW_ERASE_MS)).then(() => fake.store.putObject(key, body, type))
        : fake.store.putObject(key, body, type),
  };
}

/** A real bridge over `store` with a phone holding its call; resolves with the call's status key. */
async function phoneOnTheCall(fake: FakeStore, store: MailboxStore): Promise<{ server: AgentVoxServer; statusKey: string }> {
  const { server, port } = await startBridge(0, { mailbox: { store, timings: FAST_MAILBOX_TIMINGS } });
  servers.push(server);
  const res = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: LAUNCHER, command: { type: "command", id: "mint-1", name: "remoteLink.mint", args: {} } }),
  });
  const body = (await res.json()) as { type: string; result: { link: string } };
  if (body.type !== "ack") throw new Error(`mint refused: ${JSON.stringify(body)}`);
  const phone = await openOnPhone(fake, body.result.link);
  expect(await phone.exchange("v=0 user-phone", "user-phone")).toBe(FAKE_SDP_ANSWER);
  const call = phone.call();
  if (call === null) throw new Error("the accepted answer carried no call channel");
  const statusKey = `calls/${call.id}/status`;
  // The bridge has started publishing the call's state to the phone.
  for (let i = 0; i < 100 && !fake.objects.has(statusKey); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fake.objects.get(statusKey)?.byteLength).toBeGreaterThan(0);
  return { server, statusKey };
}

describe("a bridge closing while a phone holds its call (shutdown erasure bug)", () => {
  it("has erased the call's status from the bucket when close() resolves", async () => {
    const fake = fakeStore();
    const { server, statusKey } = await phoneOnTheCall(fake, slowErasingStore(fake));
    servers.splice(servers.indexOf(server), 1);

    await server.close();

    expect(fake.objects.get(statusKey)?.byteLength).toBe(0);
  });
});
