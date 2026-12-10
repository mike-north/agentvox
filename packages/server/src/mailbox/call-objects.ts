/**
 * The sealed objects a phone's call uses once it is set up: the bridge's state for the phone and
 * the phone's desired state for the bridge, overwritten in place for the call's life, and the
 * phone's one-time media acknowledgement. Together they make the mailbox a `stored` surface
 * transport carrying the shared envelopes.
 *
 * - The bridge writes `{ run, rev, state, acks }` (AAD role `status`): the shared bridge state as
 *   `remote-media` may see it (never `remoteLink`), and the answers to the phone's objects. Each
 *   ack answers one `seq` of the phone's object: the state at its `rev` reflects everything the
 *   phone stated up to that `seq`, and `outcomes` holds, by command name, the shared ack or
 *   rejection of each command the bridge derived from it (none when the object changed nothing).
 * - The phone writes `{ seq, muted, call, microphoneLost }` (AAD role `control`): a statement of
 *   facts (its mic's mute, whether it still wants its call, and whether its microphone is lost),
 *   never a command. The bridge compares it with the
 *   last one it applied and turns the difference into commands from the phone's own surface
 *   identity, so the laptop never takes instructions from the bucket. `seq` is the phone's own
 *   counter, not the bridge's `rev`.
 * - The phone writes `{ mediaReady: true }` (AAD role `media`) once, when its media is up: it has
 *   applied the answer, connected, opened the data channel, heard the provider's start and has a
 *   live audio track. It is its own object, so it never competes with the desired state: a
 *   hang-up the phone states there is never overwritten by a late acknowledgement, and the
 *   bridge treats a desired `call: "ended"` as overriding any acknowledgement.
 *
 * The bridge writes its first status only once it has committed the call to this phone (the
 * acknowledgement arrived and no hang-up overrode it). The phone keeps its microphone silent
 * until it can open a status, so only one voice model hears the user while a call moves from the
 * laptop, and each spoken request reaches the agent once.
 *
 * Both are sealed under the call key, never the link key. The bridge mints a call key for each
 * call it answers and sends it, with the objects' presigned URLs, only inside the claimant
 * answer, which only the phone whose offer was accepted can open (see `CallRoutes` in `link.ts`).
 * Another holder of the same link therefore cannot read the call's state, and nothing it writes
 * opens as the phone's desired state. The bucket sees only ciphertext. Every seal draws a fresh
 * nonce, so even a rewrite of an unchanged object changes its bytes: that is how the phone tells a
 * heartbeat rewrite from a laptop that went quiet, without a field for it.
 *
 * Like `crypto.ts` and `link.ts` this module is isomorphic: no `node:` imports and no `Buffer`.
 *
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md ("Step 5: the phone on the mailbox transport")
 */
import { ackEnvelopeSchema, bridgeStateSchema, rejectedEnvelopeSchema } from "@agtvox/contracts";
import { z } from "zod";
import { open, seal } from "./crypto.js";
import { controlAad, mediaAad, rejoinRoutesSchema, statusAad } from "./link.js";
import { rejoinDispositionSchema } from "./rejoin-wire.js";

/**
 * The commands a desired-state object can give rise to, in the order the bridge applies them: a
 * mute change first, then a lost or recovered microphone, then a hang-up, so "mute, then hang up"
 * between two polls applies both, and a loss stated just before a hang-up still reaches the call.
 */
export const DESIRED_STATE_COMMANDS = ["call.setMuted", "call.reportMicrophone", "call.hangUp"] as const;

/** A command the bridge can derive from the phone's desired state. */
export type DesiredStateCommand = (typeof DESIRED_STATE_COMMANDS)[number];

/** The bridge's answer to one of the phone's objects: see the module comment. */
const mailboxAckSchema = z.strictObject({
  seq: z.number().int().positive(),
  rev: z.number().int().nonnegative(),
  outcomes: z.array(
    z.strictObject({ name: z.enum(DESIRED_STATE_COMMANDS), answer: z.union([ackEnvelopeSchema, rejectedEnvelopeSchema]) }),
  ),
});

/** One answer to the phone's object at `seq`. */
export type MailboxAck = z.infer<typeof mailboxAckSchema>;

/** Plaintext of the bridge's sealed object for the phone. */
export const MAILBOX_STATE_SCHEMA = z.strictObject({
  run: z.string().min(1),
  rev: z.number().int().nonnegative(),
  state: bridgeStateSchema,
  acks: z.array(mailboxAckSchema),
  routes: rejoinRoutesSchema.optional(),
  rejoinAttempt: z.number().int().positive().optional(),
  rejoinEnded: rejoinDispositionSchema.optional(),
});

/** The bridge's object for the phone, as both ends handle it. */
export type MailboxState = z.infer<typeof MAILBOX_STATE_SCHEMA>;

/**
 * Plaintext of the phone's sealed desired-state object. `call` is `up` while the phone wants its
 * call and `ended` once its user hung up; `microphoneLost` is true while the phone's microphone is
 * gone and no other could be opened (see `call.reportMicrophone`). Strict, so nothing else, a
 * command least of all, rides along.
 */
export const DESIRED_STATE_SCHEMA = z.strictObject({
  seq: z.number().int().positive(),
  muted: z.boolean(),
  call: z.enum(["up", "ended"]),
  microphoneLost: z.boolean(),
  routesRevision: z.number().int().positive().optional(),
});

/** Plaintext of the phone's sealed media acknowledgement; see the module comment. */
export const MEDIA_READY_SCHEMA = z.strictObject({ mediaReady: z.literal(true), attempt: z.number().int().positive().optional() });

/** The phone's statement of what it wants, as both ends handle it. */
export type DesiredState = z.infer<typeof DESIRED_STATE_SCHEMA>;

/** Seals the bridge's object for mailbox `id` under the call key. */
export function sealMailboxState(callKey: Uint8Array, id: string, object: MailboxState): Promise<Uint8Array> {
  return seal(callKey, statusAad(id), JSON.stringify(object));
}

/**
 * Opens the bridge's object; throws when it does not open under the call key for this mailbox's
 * status role, or is not one.
 */
export async function openMailboxState(callKey: Uint8Array, id: string, body: Uint8Array): Promise<MailboxState> {
  return MAILBOX_STATE_SCHEMA.parse(JSON.parse(await open(callKey, statusAad(id), body)));
}

/** Seals the phone's desired state for mailbox `id` under the call key. */
export function sealDesiredState(callKey: Uint8Array, id: string, desired: DesiredState): Promise<Uint8Array> {
  return seal(callKey, controlAad(id), JSON.stringify(desired));
}

/**
 * Opens the phone's desired state; throws when it does not open under the call key for this
 * mailbox's control role, or is not one. A body sealed under the link key, as any other holder of
 * the link could make, does not open.
 */
export async function openDesiredState(callKey: Uint8Array, id: string, body: Uint8Array): Promise<DesiredState> {
  return DESIRED_STATE_SCHEMA.parse(JSON.parse(await open(callKey, controlAad(id), body)));
}

/** Seals the phone's media acknowledgement for mailbox `id` under the call key. */
export function sealMediaReady(callKey: Uint8Array, id: string, attempt?: number): Promise<Uint8Array> {
  return seal(callKey, mediaAad(id), JSON.stringify({ mediaReady: true, attempt }));
}

/**
 * Whether `body` is the phone's media acknowledgement for this call: true only when it opens under
 * the call key for this mailbox's media role and is one. Anything else, including a desired state
 * or an acknowledgement from an earlier call (another call key), is not.
 */
export async function opensAsMediaReady(callKey: Uint8Array, id: string, body: Uint8Array, attempt?: number): Promise<boolean> {
  try {
    const ready = MEDIA_READY_SCHEMA.safeParse(JSON.parse(await open(callKey, mediaAad(id), body)));
    return ready.success && ready.data.attempt === attempt;
  } catch {
    return false;
  }
}
