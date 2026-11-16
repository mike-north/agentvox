/**
 * The user boundary and text of /agentvox:link, independent of engine and transport calls.
 * Only an engine-attested direct user origin may ask to mint. Unknown and unstamped
 * sources fail closed, including voice deliveries relayed into the coding session.
 * The command file can reach the model, so it contains help only and never mints.
 */
import { matches } from "./surface";
import type { BandCommand, Shape } from "./surface";

/** A refusal carries no invitation and needs no bridge request. */
export const PHONE_LINK_ORIGIN_REFUSAL = "This command needs you to type /agentvox:link directly in this session.";

/**
 * Classifies metadata already stamped by the engine. The caller must supply the command
 * event's origin, never a message prefix or a program's claim to be speaking as the user.
 */
export function isDirectUserCommand(origin: unknown): boolean {
  if (typeof origin !== "object" || origin === null || !("kind" in origin)) return false;
  return origin.kind === "composer" || origin.kind === "bridge";
}

/** A user invitation request: an idle bridge may bind here, but another active call cannot move. */
export function phoneLinkCommand(id: string, sessionId: string): BandCommand {
  return { type: "command", id, name: "remoteLink.mintForSession", args: { sessionId } };
}

/** The secret result belongs only to the command's returned transcript text. */
export interface PhoneLinkResult {
  /** Public mailbox identifier, safe to show independently of the invitation. */
  readonly id: string;
  /** Complete joining credential, including its fragment key. */
  readonly link: string;
  /** Signing deadline; credential expiry may shorten the usual 15-minute window. */
  readonly expiresAt: string;
}

/** The exact result shared with the bridge; unknown fields are not partly trusted. */
export const PHONE_LINK_RESULT_SHAPE: Shape = {
  object: { id: "string", link: "string", expiresAt: "string" },
};

/** A bridge acknowledgement carrying precisely an invitation, or no usable result. */
export function parsePhoneLinkResult(value: unknown): PhoneLinkResult | null {
  return matches(PHONE_LINK_RESULT_SHAPE, value) ? value as PhoneLinkResult : null;
}

/** The invitation and its exposure are shown together every time it enters the conversation. */
export function phoneLinkText(result: PhoneLinkResult): string {
  return `Join this session's call with this link:\n${result.link}\n` +
    `It works once and expires at ${result.expiresAt} (normally about 15 minutes).\n` +
    "The link stays in conversation history, syncs to remote viewers, and is visible to the model. " +
    "Before it is used, anyone with a copy can join and take over the call.";
}
