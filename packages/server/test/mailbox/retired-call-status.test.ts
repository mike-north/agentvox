/**
 * An ended phone's retained status belongs only to its call. A status write already
 * in flight may finish after a later phone joins; its coalesced terminal write must
 * never expose the later call under the retired phone's channel key. A delayed
 * answer must preserve the current phone's exclusive control. The real router,
 * mailbox and phone exchange run against a fake store and voice service.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md ("End")
 */
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import type { AckEnvelope, CommandName, SurfaceIdentity } from "@agtvox/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openMailboxState, sealDesiredState } from "../../src/mailbox/call-objects.js";
import { ENDED_STATUS_KEPT_MS } from "../../src/mailbox/mailbox.js";
import { NoAnswerError } from "../../src/web/mailbox-transport.js";
import type { BridgeState } from "@agtvox/contracts";
import type { AgentVoxServer } from "../../src/server.js";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, storeFetch } from "./fake-phone.js";
import { fakeStore } from "./fake-store.js";

/** Human terminal identity used only to exercise the existing real mint route. */
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "retired-link-test" };

/** The fixture server and blocked store write are owned even when an assertion fails. */
let server: AgentVoxServer | undefined;
let releaseWrite: () => void = () => undefined;

afterEach(async () => {
  releaseWrite();
  await server?.close();
  server = undefined;
  vi.useRealTimers();
});

/**
 * Sends an existing capability without logging its secret result. Closing each HTTP
 * connection keeps each command independent of a retired server's pooled socket.
 */
async function command(
  base: string,
  name: CommandName,
  args: unknown,
  id: string,
): Promise<AckEnvelope> {
  const response = await fetch(`${base}/api/surface/commands`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ surface: LAUNCHER, command: { type: "command", id, name, args } }),
  });
  const answer = bridgeEnvelopeSchema.parse(await response.json());
  if (answer.type !== "ack") throw new Error(`Fixture command ${name} was not acknowledged`);
  return answer;
}

/** A fresh invitation, kept only in test memory and parsed against its public contract. */
async function mint(base: string, id: string): Promise<string> {
  const answer = await command(base, "remoteLink.mint", {}, id);
  return commandResultSchemas["remoteLink.mint"].parse(answer.result).link;
}

describe("an ended phone's retained mailbox status", () => {
  it("bug: a delayed final status write must not publish the next call to the retired phone", async () => {
    const fake = fakeStore();
    let blockedKey: string | null = null;
    let blocked = false;
    // The first write is the committed status, published before the call is the phone's; the call's
    // own first write is the one held here.
    let passed = 0;
    let enteredWrite: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enteredWrite = resolve;
    });
    const held = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const started = await startBridge(0, {
      mailbox: {
        store: {
          ...fake.store,
          async putObject(key, body, contentType) {
            if (!blocked && key === blockedKey && body.byteLength > 0 && passed++ === 1) {
              blocked = true;
              enteredWrite();
              await held;
            }
            return fake.store.putObject(key, body, contentType);
          },
        },
        // Keep the production ending grace; faster offer/control polls only shorten setup.
        timings: { ...FAST_MAILBOX_TIMINGS, endedStatusKeptMs: ENDED_STATUS_KEPT_MS },
      },
    });
    server = started.server;
    const base = `http://127.0.0.1:${String(started.port)}`;
    const first = await openOnPhone(fake, await mint(base, "mint-first"));
    blockedKey = `calls/${first.link.id}/status`;
    expect(await first.exchange("v=0 first-phone", "first-phone")).toBe(FAKE_SDP_ANSWER);
    await entered;
    const firstCall = first.call();
    if (firstCall === null)
      throw new Error("The first accepted phone must hold its own call channel");

    await command(base, "call.hangUp", {}, "end-first");
    expect(server.stateStore.state.call.phase).toBe("idle");
    const later = await openOnPhone(fake, await mint(base, "mint-later"));
    expect(await later.exchange("v=0 later-phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
    await vi.waitFor(() => { expect(started.server.stateStore.state.call.phase).toBe("live"); });
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(later.link.id).not.toBe(first.link.id);

    releaseWrite();
    await vi.waitFor(() => {
      expect(
        fake.writes.filter((write) => write.key === blockedKey && write.body.byteLength > 0).length,
      ).toBeGreaterThanOrEqual(3);
    });
    const retiredBody = fake.objects.get(blockedKey);
    if (retiredBody === undefined)
      throw new Error("The first call's retained status must exist during its ending grace");
    const retired = await openMailboxState(firstCall.callKey, firstCall.id, retiredBody);
    expect(retired.state.call.phase).toBe("idle");
  });

  it("refuses the former phone's retained controls while a later phone holds the call", async () => {
    const fake = fakeStore();
    const started = await startBridge(0, {
      mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    });
    server = started.server;
    const base = `http://127.0.0.1:${String(started.port)}`;
    const first = await openOnPhone(fake, await mint(base, "mint-first"));
    expect(await first.exchange("v=0 first-phone", "first-phone")).toBe(FAKE_SDP_ANSWER);
    await vi.waitFor(() => { expect(started.server.stateStore.state.call.phase).toBe("live"); });
    const oldCall = first.call();
    if (oldCall === null) throw new Error("The first phone must have its own channel");
    await command(base, "call.hangUp", {}, "end-first");
    const later = await openOnPhone(fake, await mint(base, "mint-later"));
    expect(await later.exchange("v=0 later-phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
    await vi.waitFor(() => { expect(started.server.stateStore.state.call.phase).toBe("live"); });
    const newCall = later.call();
    if (newCall === null) throw new Error("The later phone must have its own channel");

    // Storage may still accept a presigned PUT; retiring the application authority is the boundary.
    const oldControl = await sealDesiredState(oldCall.callKey, oldCall.id, {
      seq: 99,
      muted: true,
      call: "ended",
      microphoneLost: true,
    });
    expect(
      (await storeFetch(fake)(oldCall.controlPutUrl, { method: "PUT", body: oldControl.slice() }))
        .ok,
    ).toBe(true);
    for (const [name, args] of [
      ["call.setMuted", { muted: true }],
      ["call.reportMicrophone", { lost: true }],
      ["call.hangUp", {}],
    ] as const) {
      const response = await fetch(`${base}/api/surface/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({
          surface: { host: "phone", role: "remote-media", id: oldCall.id },
          command: { type: "command", id: `retired-${name}`, name, args },
        }),
      });
      const outcome = bridgeEnvelopeSchema.parse(await response.json());
      expect(outcome.type).toBe("rejected");
      if (outcome.type !== "rejected") throw new Error("A retired phone must be refused");
      expect(outcome.reason).toBe("not-allowed-now");
    }
    // Even an attacker handed the new path cannot authenticate it with the retired call's key.
    const forged = await sealDesiredState(oldCall.callKey, newCall.id, {
      seq: 100,
      muted: true,
      call: "ended",
      microphoneLost: true,
    });
    await storeFetch(fake)(newCall.controlPutUrl, { method: "PUT", body: forged.slice() });
    await new Promise((resolve) => setTimeout(resolve, FAST_MAILBOX_TIMINGS.controlPollMs * 4));
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(server.stateStore.state.muted).toBe(false);

    // The control poll is exercised positively: the actual current phone can still mute.
    const connection = later.connect({ onState: () => undefined, onLink: () => undefined });
    try {
      connection.start();
      expect((await connection.send("call.setMuted", { muted: true })).ok).toBe(true);
      expect(server.stateStore.state.muted).toBe(true);
    } finally {
      connection.stop();
    }
  });

  it("an invitation expired without joining reveals no later call and has no control authority", async () => {
    const now = new Date("2026-11-14T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const fake = fakeStore();
    let shortCredential = true;
    const started = await startBridge(0, {
      mailbox: {
        store: {
          ...fake.store,
          credentialExpiry: () =>
            Promise.resolve(shortCredential ? new Date("2026-11-14T10:00:00.100Z") : null),
        },
        timings: FAST_MAILBOX_TIMINGS,
      },
    });
    server = started.server;
    const base = `http://127.0.0.1:${String(started.port)}`;
    const expired = await openOnPhone(fake, await mint(base, "mint-expiring"));
    await vi.waitFor(() => {
      expect(server?.stateStore.state.remoteLink).toBeNull();
    });
    shortCredential = false;
    const later = await openOnPhone(fake, await mint(base, "mint-later"));
    expect(await later.exchange("v=0 later-phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
    await vi.waitFor(() => { expect(started.server.stateStore.state.call.phase).toBe("live"); });
    const laterCall = later.call();
    if (laterCall === null) throw new Error("The later phone must have its own channel");
    await vi.waitFor(() => {
      expect(fake.objects.get(`calls/${laterCall.id}/status`)?.byteLength).toBeGreaterThan(0);
    });
    const body = fake.objects.get(`calls/${laterCall.id}/status`);
    if (body === undefined) throw new Error("The later phone's state must be published");
    await expect(openMailboxState(expired.link.key, laterCall.id, body)).rejects.toThrow();
    const exchange = expired.exchange("v=0 expired-phone", "expired-phone");
    const noAnswer = expect(exchange).rejects.toBeInstanceOf(NoAnswerError);
    await expired.elapseAnswerWait();
    await noAnswer;
    expect(server.stateStore.state.call.phase).toBe("live");
    expect(server.stateStore.state.muted).toBe(false);
  });

  it("still shows the joined phone its own ending and hang-up acknowledgement", async () => {
    const fake = fakeStore();
    const started = await startBridge(0, {
      mailbox: { store: fake.store, timings: FAST_MAILBOX_TIMINGS },
    });
    server = started.server;
    const base = `http://127.0.0.1:${String(started.port)}`;
    const phone = await openOnPhone(fake, await mint(base, "mint-current"));
    expect(await phone.exchange("v=0 current-phone", "current-phone")).toBe(FAKE_SDP_ANSWER);
    const seen: BridgeState[] = [];
    const connection = phone.connect({
      onState: (state) => {
        seen.push(state);
      },
      onLink: () => undefined,
    });
    try {
      connection.start();
      await vi.waitFor(() => {
        expect(seen.at(-1)?.call.phase).toBe("live");
      });
      expect((await connection.send("call.hangUp", {})).ok).toBe(true);
      await vi.waitFor(() => {
        expect(seen.at(-1)?.call.phase).toBe("idle");
      });
      expect(server.stateStore.state.call.phase).toBe("idle");
    } finally {
      connection.stop();
    }
  });

  for (const attempt of ["read status", "write controls", "fail reply"] as const) {
    const name =
      attempt === "fail reply"
        ? "bug: an upload failure for a retired answer must not end a later call"
        : `bug: an answer uploaded after retirement cannot let the old phone ${attempt} on the next call`;
    it(name, async () => {
      const fake = fakeStore();
      const readKeys: string[] = [];
      let blockedKey: string | null = null;
      let blocked = false;
      let enteredWrite: () => void = () => undefined;
      const entered = new Promise<void>((resolve) => {
        enteredWrite = resolve;
      });
      const held = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const started = await startBridge(0, {
        mailbox: {
          store: {
            ...fake.store,
            getObject(key, maxBytes) {
              readKeys.push(key);
              return fake.store.getObject(key, maxBytes);
            },
            async putObject(key, body, contentType) {
              if (!blocked && key === blockedKey && body.byteLength > 0) {
                blocked = true;
                enteredWrite();
                await held;
                if (attempt === "fail reply") throw new Error("synthetic delayed upload failure");
              }
              return fake.store.putObject(key, body, contentType);
            },
          },
          timings: FAST_MAILBOX_TIMINGS,
        },
      });
      server = started.server;
      const base = `http://127.0.0.1:${String(started.port)}`;
      const first = await openOnPhone(fake, await mint(base, "mint-first"));
      blockedKey = `calls/${first.link.id}/answer`;
      const firstExchange = first.exchange("v=0 first-phone", "first-phone");
      // Cleanup may release the held reply after a failed assertion; no detached rejection escapes.
      void firstExchange.catch(() => undefined);
      try {
        await entered;
        await command(base, "call.hangUp", {}, "end-first");
        const later = await openOnPhone(fake, await mint(base, "mint-later"));
        expect(await later.exchange("v=0 later-phone", "later-phone")).toBe(FAKE_SDP_ANSWER);
        await vi.waitFor(() => { expect(started.server.stateStore.state.call.phase).toBe("live"); });
        expect(server.stateStore.state.call.phase).toBe("live");
        releaseWrite();
        if (attempt === "fail reply") {
          const noAnswer = expect(firstExchange).rejects.toBeInstanceOf(NoAnswerError);
          await first.elapseAnswerWait();
          await noAnswer;
          expect(server.stateStore.state.call.phase).toBe("live");
          expect(server.stateStore.state.muted).toBe(false);
          return;
        }
        expect(await firstExchange).toBe(FAKE_SDP_ANSWER);
        const oldCall = first.call();
        if (oldCall === null)
          throw new Error("The delayed accepted reply carries its retired channel");
        if (attempt === "read status") {
          await new Promise((resolve) => setTimeout(resolve, FAST_MAILBOX_TIMINGS.controlPollMs * 4));
          const body = fake.objects.get(`calls/${oldCall.id}/status`);
          const state =
            body === undefined || body.byteLength === 0
              ? null
              : await openMailboxState(oldCall.callKey, oldCall.id, body);
          expect(state?.state.call.phase ?? "idle").toBe("idle");
        } else {
          const laterCall = later.call();
          if (laterCall === null) throw new Error("The later phone must have its own channel");
          const put = storeFetch(fake);
          const oldControl = await sealDesiredState(oldCall.callKey, oldCall.id, {
            seq: 1,
            muted: true,
            call: "ended",
            microphoneLost: true,
          });
          expect((await put(oldCall.controlPutUrl, { method: "PUT", body: oldControl.slice() })).ok).toBe(true);
          const laterControl = await sealDesiredState(laterCall.callKey, laterCall.id, {
            seq: 1,
            muted: false,
            call: "up",
            microphoneLost: false,
          });
          expect((await put(laterCall.controlPutUrl, { method: "PUT", body: laterControl.slice() })).ok).toBe(true);

          // The current phone's no-op ack proves a control poll completed after the delayed answer.
          await vi.waitFor(async () => {
            const body = fake.objects.get(`calls/${laterCall.id}/status`);
            const status = body === undefined ? null : await openMailboxState(laterCall.callKey, laterCall.id, body);
            expect(readKeys).not.toContain(`calls/${oldCall.id}/control`);
            expect(status?.acks.find((ack) => ack.seq === 1)?.outcomes).toEqual([]);
          });
          expect(server.stateStore.state.call.phase).toBe("live");
          expect(server.stateStore.state.muted).toBe(false);
        }
      } finally {
        releaseWrite();
        await first.elapseAnswerWait();
        await firstExchange.catch(() => undefined);
      }
    });
  }
});
