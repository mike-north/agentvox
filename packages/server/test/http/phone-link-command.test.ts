/**
 * A session's user command asks for its phone invitation through a named control
 * capability, on the requesting connection. It cannot mint for another binding,
 * inherit the terminal launcher's authority, or leave the secret in polling state.
 * The real router and mailbox use a fake store and an explicitly synthetic session.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands")
 */
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import type { SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentVoxServer } from "../../src/server.js";
import { startBridge } from "../conformance/bridge-fixture.js";
import { fakeStore } from "../mailbox/fake-store.js";
import { FAST_MAILBOX_TIMINGS } from "../mailbox/fake-phone.js";

/** The module remains a control surface; it never claims the launcher's role. */
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "user-link-command" };
const HERE = "synthetic-command-session";
let server: AgentVoxServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A fake binding never resolves, attaches to, or sends anything to a real session. */
function bind(sessionId: string): void {
  server?.bindSession({ sessionId, socketPath: "/tmp/vox-synthetic-command.sock", token: null,
    label: "synthetic-command", cwd: "/synthetic-command", interrupt: { kind: "none" } });
}

/** One request with explicit transport choice; responses stay in test memory. */
async function send(surface: SurfaceIdentity, args: unknown, poll = false): Promise<unknown> {
  const response = await fetch("http://127.0.0.1:47981/api/surface/commands", {
    method: "POST", headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ surface,
      command: { type: "command", id: "mint-for-session", name: "remoteLink.mintForSession", args },
      ...(poll ? { answer: "poll" } : {}) }),
  });
  return response.json();
}

/** A private-home fixture on the assigned test port, with no real storage credentials. */
async function fixture(mailbox = true): Promise<ReturnType<typeof fakeStore>> {
  const fake = fakeStore();
  const started = await startBridge(47981, mailbox ? {
    mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
  } : {});
  server = started.server;
  return fake;
}

describe("the session-command invitation capability through the real router", () => {
  it("returns the current session's invitation to the control caller, never in shared state", async () => {
    await fixture();
    bind(HERE);
    const result = bridgeEnvelopeSchema.parse(await send(BAND, { sessionId: HERE }));
    expect(result.type).toBe("ack");
    if (result.type !== "ack") throw new Error("The matching session's command must be accepted");
    const minted = commandResultSchemas["remoteLink.mint"].parse(result.result);
    expect(new URL(minted.link).hash.startsWith("#m=")).toBe(true);
    expect(server?.stateStore.state.remoteLink).toEqual({ id: minted.id, expiresAt: minted.expiresAt });
    expect(JSON.stringify(server?.stateStore.state).includes(minted.link)).toBe(false);
  });

  for (const role of ["media", "remote-media", "launcher"] as const) {
    it(`refuses a ${role} caller without minting`, async () => {
      const fake = await fixture();
      bind(HERE);
      expect(await send({ host: "test", role, id: "wrong-role" }, { sessionId: HERE }))
        .toMatchObject({ type: "rejected", reason: "not-allowed" });
      expect(fake.objects.size).toBe(0);
    });
  }

  for (const binding of [null, "another-synthetic-session"] as const) {
    it(`refuses a different or absent binding (${String(binding)}) without minting`, async () => {
      const fake = await fixture();
      if (binding !== null) bind(binding);
      expect(await send(BAND, { sessionId: HERE }))
        .toMatchObject({ type: "rejected", reason: "not-allowed-now" });
      expect(fake.objects.size).toBe(0);
    });
  }

  it("reports absent mailbox configuration plainly for the matching session", async () => {
    await fixture(false);
    bind(HERE);
    expect(await send(BAND, { sessionId: HERE })).toMatchObject({ type: "rejected", reason: "unavailable",
      message: "Remote links are not configured." });
  });

  it("never mints a link for a stored response", async () => {
    const fake = await fixture();
    bind(HERE);
    expect(await send(BAND, { sessionId: HERE }, true)).toEqual({ ok: true });
    expect(fake.objects.size).toBe(0);
    expect(server?.stateStore.state.remoteLink).toBeNull();
  });
});
