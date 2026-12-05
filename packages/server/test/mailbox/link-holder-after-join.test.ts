/**
 * Regression for a mailbox lifetime bug: a second holder of a phone link, who opened the link
 * while its page URL was still valid, can follow and steer the call that another phone joined.
 *
 * The link (its `#m=` fragment key) and the sealed routes in the page copy are the same for every
 * holder. The call-time routes (the bridge's status GET and the phone's control PUT) are presigned
 * for 12 hours and the objects behind them are sealed only under the link key, so after the
 * user's phone has joined, any other holder can read the call's state (session label, directory,
 * session id, a held permission's description) and write a desired state that mutes or hangs up
 * the user's call. The link is single-use for joining; it must be single-use for the call too.
 *
 * Expected behavior, from the design: once a phone has joined, only that phone reads the call's
 * state and only that phone's statements change it. Another holder of the same link learns
 * nothing about the call and cannot mute it or hang it up.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md ("Answer", "The call-time objects")
 * @see ../../../../docs/phone-link.md ("The link is a credential")
 */
import type { BridgeState, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentVoxServer } from "../../src/server.js";
import type { MailboxConnection } from "../../src/web/mailbox-connection.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, TIME_SCALE } from "./fake-phone.js";
import { fakeStore, type FakeStore } from "./fake-store.js";

/** The launcher that mints the link, as `vox link` does. */
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "link-run-1" };

/** The phone page's own status poll, in the fake phone's scaled time (`mailbox-connection.ts`). */
const PHONE_STATUS_POLL_REAL_MS = 3000 / TIME_SCALE;

/** How long the second holder is watched: several of its status polls and the bridge's control polls. */
const WATCH_MS = PHONE_STATUS_POLL_REAL_MS * 8;

let fake: FakeStore;
let server: AgentVoxServer;
let baseUrl: string;
const connections: MailboxConnection[] = [];

beforeEach(async () => {
  fake = fakeStore();
  const started = await startBridge(0, { mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS } });
  server = started.server;
  baseUrl = `http://127.0.0.1:${String(started.port)}`;
});

afterEach(async () => {
  for (const c of connections.splice(0)) c.stop();
  await server.close();
});

async function mint(): Promise<string> {
  const res = await fetch(`${baseUrl}/api/surface/commands`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: LAUNCHER, command: { type: "command", id: "mint-1", name: "remoteLink.mint", args: {} } }),
  });
  const body = (await res.json()) as { type: string; result: { link: string } };
  if (body.type !== "ack") throw new Error(`mint refused: ${JSON.stringify(body)}`);
  return body.result.link;
}

/** The user's phone joins with the link; resolves once the call is live on the phone. */
async function userPhoneJoins(link: string): Promise<void> {
  const phone = await openOnPhone(fake, link);
  expect(await phone.exchange("v=0 user-phone", "user-phone")).toBe(FAKE_SDP_ANSWER);
  const states: BridgeState[] = [];
  const conn = phone.connect({ onState: (state) => states.push(state), onLink: () => undefined });
  connections.push(conn);
  conn.start();
  await vi.waitFor(() => {
    expect(states.at(-1)?.call).toEqual({ phase: "live", media: "phone", placement: null, inference: "active" });
  });
}

/** Resolves after `ms` of real time; the negative checks below need a bounded watch. */
function elapse(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("a second holder of a phone link, after the user's phone joined (mailbox lifetime bug)", () => {
  it("cannot read the call's state", async () => {
    const link = await mint();
    // The second holder opened the link while its page URL was valid, as anyone who saw it could.
    const holder = await openOnPhone(fake, link);
    await userPhoneJoins(link);

    const seen: BridgeState[] = [];
    const conn = holder.connect({ onState: (state) => seen.push(state), onLink: () => undefined });
    connections.push(conn);
    conn.start();
    await elapse(WATCH_MS);

    expect(server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
    expect(seen).toEqual([]);
  });

  it("cannot hang up or mute the call", async () => {
    const link = await mint();
    const holder = await openOnPhone(fake, link);
    await userPhoneJoins(link);

    const conn = holder.connect({ onState: () => undefined, onLink: () => undefined });
    connections.push(conn);
    conn.start();
    // Whatever the holder's page does with these, the bridge must not act on them.
    void conn.send("call.setMuted", { muted: true }).catch(() => undefined);
    void conn.send("call.hangUp", {}).catch(() => undefined);
    await elapse(WATCH_MS);

    expect(server.stateStore.state.call).toMatchObject({ phase: "live", media: "phone" });
    expect(server.stateStore.state.muted).toBe(false);
  });
});
