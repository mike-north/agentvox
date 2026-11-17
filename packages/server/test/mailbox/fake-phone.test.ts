/**
 * Fixture scheduling keeps a real bridge's asynchronous storage and crypto independent of
 * the phone's answer budget. Integration tests choose when an unanswered exchange expires;
 * the transport unit tests separately verify the production one-minute deadline.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-mailbox-remote-design.md (Answer)
 */
import { bridgeEnvelopeSchema, commandResultSchemas } from "@agtvox/contracts";
import { expect, it, vi } from "vitest";
import { FAKE_SDP_ANSWER, startBridge } from "../conformance/bridge-fixture.js";
import { ANSWER_WAIT_MS, NoAnswerError } from "../../src/web/mailbox-transport.js";
import { FAST_MAILBOX_TIMINGS, openOnPhone, TIME_SCALE } from "./fake-phone.js";
import { fakeStore } from "./fake-store.js";

it.each(["answered", "unanswered"] as const)("bug: a delayed bridge answer does not spend the fake phone's answer budget in wall time (%s)", async (outcome) => {
  const fake = fakeStore();
  let hold = false;
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const preparing = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { server, port } = await startBridge(0, {
    mailbox: { store: { ...fake.store, credentialExpiry: async () => {
      if (hold) { reached(); await gate; }
      return fake.store.credentialExpiry();
    } }, timings: FAST_MAILBOX_TIMINGS },
  });
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/api/surface/commands`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: { host: "cli", role: "launcher", id: "fixture-clock" },
        command: { type: "command", id: "mint", name: "remoteLink.mint", args: {} } }),
    });
    const minted = bridgeEnvelopeSchema.parse(await response.json());
    if (minted.type !== "ack") throw new Error("The fixture invitation must be acknowledged");
    const phone = await openOnPhone(fake, commandResultSchemas["remoteLink.mint"].parse(minted.result).link);
    hold = true;
    // Intervals and native crypto remain real. Only timeout callbacks are moved forward,
    // reproducing a busy event loop without making the regression wait in real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const result = phone.exchange("v=0 fixture", "fixture-phone");
    void result.then(() => { settled = true; }, () => { settled = true; });
    await preparing;
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS / TIME_SCALE);
    expect(settled).toBe(false);
    if (outcome === "unanswered") {
      const assertion = expect(result).rejects.toBeInstanceOf(NoAnswerError);
      await phone.elapseAnswerWait();
      await vi.advanceTimersByTimeAsync(FAST_MAILBOX_TIMINGS.offerPollMs);
      await assertion;
    } else {
      release();
      await vi.waitFor(() => { expect(settled).toBe(true); });
      expect(await result).toBe(FAKE_SDP_ANSWER);
      await phone.elapseAnswerWait();
    }
  } finally {
    release();
    vi.useRealTimers();
    await server.close();
  }
});
