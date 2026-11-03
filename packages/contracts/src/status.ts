/**
 * The bridge status contract: the snapshot of bridge state that the bridge builds for the phone,
 * which reads it, sealed, from the mailbox. The surface contract's `BridgeState` (see
 * `surface-state.ts`) is what every other surface renders from; this status remains only until the
 * phone moves onto it.
 *
 * The type and its schema are defined side by side and must describe the same value; readers
 * that receive a status over a wire validate it with {@link serverStatusSchema}.
 */
import { z } from "zod";

/**
 * State of the S3 mailbox that lets a phone join a call without reaching the laptop directly.
 * `pending` is the one disposable link currently waiting for a phone's offer (null when none was
 * minted, it expired, or it was consumed), by its id and expiry only: the link's fragment is its
 * key, so the link itself goes only to the surface that minted it. `remoteLive` is true while a
 * call answered through the mailbox is in progress.
 */
export interface MailboxStatus {
  readonly pending: { readonly id: string; readonly expiresAt: string } | null;
  readonly remoteLive: boolean;
}

/** Snapshot of server state for the phone, through the mailbox. */
export interface ServerStatus {
  /** The Claude Code session the bridge is bound to, as shown to the user; null when unbound. */
  readonly boundSession: { readonly label: string; readonly cwd: string | null; readonly sessionId: string | null } | null;
  /**
   * Whether the bound session is still there to talk to: its Claude Code process runs and its
   * inbox socket exists, rechecked every few seconds. False when no session is bound.
   */
  readonly sessionReachable: boolean;
  readonly voiceConnected: boolean;
  /** Whether the microphone is muted at the bridge's request (the terminal's Mute button). */
  readonly voiceMuted: boolean;
  readonly activeDelegationId: string | null;
  readonly pendingPermission: { readonly requestId: string; readonly toolName: string; readonly description: string } | null;
  readonly hooksSeen: boolean;
  /** Remote-link mailbox state, when remote links are configured; null otherwise. */
  readonly mailbox: MailboxStatus | null;
}

/** Runtime schema of the bridge status ({@link ServerStatus}); also validates the status a phone reads from the mailbox. */
export const serverStatusSchema = z.object({
  boundSession: z
    .object({ label: z.string(), cwd: z.string().nullable(), sessionId: z.string().nullable() })
    .nullable(),
  sessionReachable: z.boolean(),
  voiceConnected: z.boolean(),
  voiceMuted: z.boolean(),
  activeDelegationId: z.string().nullable(),
  pendingPermission: z
    .object({ requestId: z.string(), toolName: z.string(), description: z.string() })
    .nullable(),
  hooksSeen: z.boolean(),
  mailbox: z
    .object({
      pending: z.object({ id: z.string(), expiresAt: z.string() }).nullable(),
      remoteLive: z.boolean(),
    })
    .nullable(),
});
