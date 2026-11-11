/**
 * Tests for the two sealed objects a phone's call uses once it is up: the bridge's
 * `{ run, rev, state, acks }` (AAD role `status`) and the phone's desired-state
 * `{ seq, muted, call }` (AAD role `control`).
 *
 * Expected shapes are written from the plan's step 5: the bridge's object carries the shared
 * `state` and the answers to the phone's objects, each answering a `seq`; the phone's object is a
 * statement of facts, never a command.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Transports")
 */
import type { BridgeState } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { open, seal } from "../../src/mailbox/crypto.js";
import {
  DESIRED_STATE_SCHEMA,
  MAILBOX_STATE_SCHEMA,
  openDesiredState,
  openMailboxState,
  sealDesiredState,
  sealMailboxState,
  type DesiredState,
  type MailboxState,
} from "../../src/mailbox/call-objects.js";
import { controlAad, statusAad } from "../../src/mailbox/link.js";

const KEY = new Uint8Array(32).fill(5);
const ID = "mailbox-1";

/** A live phone call as `remote-media` sees it: no `remoteLink` key at all. */
const PHONE_STATE: BridgeState = {
  call: { phase: "live", media: "phone", placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  features: { remoteLinks: true, voice: { missing: [] } },
};

const OBJECT: MailboxState = {
  run: "r_1",
  rev: 7,
  state: PHONE_STATE,
  acks: [{ seq: 2, rev: 7, outcomes: [{ name: "call.setMuted", answer: { type: "ack", commandId: "phone-2-mute", rev: 7 } }] }],
};

describe("MAILBOX_STATE_SCHEMA", () => {
  it("accepts the bridge's run, rev, state and acks", () => {
    expect(MAILBOX_STATE_SCHEMA.parse(OBJECT)).toEqual(OBJECT);
  });

  it("accepts an ack with no outcomes: an object that asked for no change is still answered", () => {
    const quiet = { ...OBJECT, acks: [{ seq: 3, rev: 7, outcomes: [] }] };
    expect(MAILBOX_STATE_SCHEMA.parse(quiet)).toEqual(quiet);
  });

  it("accepts a rejection among the outcomes", () => {
    const rejected = {
      ...OBJECT,
      acks: [{ seq: 3, rev: 7, outcomes: [{ name: "call.hangUp", answer: { type: "rejected", commandId: "c", reason: "failed", message: "No." } }] }],
    };
    expect(MAILBOX_STATE_SCHEMA.parse(rejected)).toEqual(rejected);
  });

  it("refuses a state carrying a link, and an outcome that is not an ack or a rejection", () => {
    const withLink = { ...OBJECT, state: { ...PHONE_STATE, remoteLink: { id: "m", expiresAt: "x", link: "https://b#m=k" } } };
    expect(MAILBOX_STATE_SCHEMA.safeParse(withLink).success).toBe(false);
    const event = { type: "event", event: { kind: "log", level: "info", message: "x" } };
    const withEvent = { ...OBJECT, acks: [{ seq: 1, rev: 1, outcomes: [{ name: "call.hangUp", answer: event }] }] };
    expect(MAILBOX_STATE_SCHEMA.safeParse(withEvent).success).toBe(false);
  });

  it("refuses an outcome for a command a desired-state object cannot give rise to", () => {
    const answer = { type: "ack", commandId: "c", rev: 1 };
    const minted = { ...OBJECT, acks: [{ seq: 1, rev: 1, outcomes: [{ name: "remoteLink.mint", answer }] }] };
    expect(MAILBOX_STATE_SCHEMA.safeParse(minted).success).toBe(false);
  });

  it("refuses the version-2 status object", () => {
    expect(MAILBOX_STATE_SCHEMA.safeParse({ seq: 1, status: {} }).success).toBe(false);
  });
});

describe("DESIRED_STATE_SCHEMA", () => {
  it("accepts the phone's seq, mute, whether it still wants its call and whether its microphone is lost", () => {
    const lost: DesiredState = { seq: 3, muted: false, call: "up", microphoneLost: true };
    expect(DESIRED_STATE_SCHEMA.parse(lost)).toEqual(lost);
    const up: DesiredState = { seq: 1, muted: true, call: "up", microphoneLost: false };
    const ended: DesiredState = { seq: 2, muted: true, call: "ended", microphoneLost: false };
    expect(DESIRED_STATE_SCHEMA.parse(up)).toEqual(up);
    expect(DESIRED_STATE_SCHEMA.parse(ended)).toEqual(ended);
  });

  it("refuses anything shaped like a command: the bridge never reads instructions from the bucket", () => {
    const command = { type: "command", id: "x", name: "remoteLink.mint", args: {} };
    expect(DESIRED_STATE_SCHEMA.safeParse(command).success).toBe(false);
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1, muted: false, call: "up", microphoneLost: false, name: "remoteLink.mint" }).success).toBe(false);
  });

  it("refuses a seq that is not a positive whole number and a call that is neither up nor ended", () => {
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 0, muted: false, call: "up", microphoneLost: false }).success).toBe(false);
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1.5, muted: false, call: "up", microphoneLost: false }).success).toBe(false);
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1, muted: false, call: "live", microphoneLost: false }).success).toBe(false);
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1, muted: false }).success).toBe(false);
  });

  it("refuses an object that leaves out the microphone, or states it as anything but a boolean", () => {
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1, muted: false, call: "up" }).success).toBe(false);
    expect(DESIRED_STATE_SCHEMA.safeParse({ seq: 1, muted: false, call: "up", microphoneLost: "lost" }).success).toBe(false);
  });
});

describe("sealing", () => {
  it("seals the bridge's object under the link key with AAD <id>/status", async () => {
    const body = await sealMailboxState(KEY, ID, OBJECT);
    expect(JSON.parse(await open(KEY, statusAad(ID), body))).toEqual(OBJECT);
    expect(await openMailboxState(KEY, ID, body)).toEqual(OBJECT);
  });

  it("seals the phone's object under the link key with AAD <id>/control", async () => {
    const desired: DesiredState = { seq: 4, muted: false, call: "ended", microphoneLost: false };
    const body = await sealDesiredState(KEY, ID, desired);
    expect(JSON.parse(await open(KEY, controlAad(ID), body))).toEqual(desired);
    expect(await openDesiredState(KEY, ID, body)).toEqual(desired);
  });

  it("does not open one as the other, or for another mailbox", async () => {
    const status = await sealMailboxState(KEY, ID, OBJECT);
    const control = await sealDesiredState(KEY, ID, { seq: 1, muted: false, call: "up", microphoneLost: false });
    await expect(openDesiredState(KEY, ID, status)).rejects.toThrow();
    await expect(openMailboxState(KEY, ID, control)).rejects.toThrow();
    await expect(openMailboxState(KEY, "mailbox-2", status)).rejects.toThrow();
  });

  it("rejects a sealed body that opens but is not the object", async () => {
    const wrong = await seal(KEY, controlAad(ID), JSON.stringify({ seq: 1, muted: false }));
    await expect(openDesiredState(KEY, ID, wrong)).rejects.toThrow();
  });
});
