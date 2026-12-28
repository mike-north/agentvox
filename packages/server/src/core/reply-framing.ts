/**
 * Chooses the words around an agent's reply for the voice model, preserving what the user may
 * have heard and what may have changed since it was written. This module decides wording only;
 * the caller owns the facts, timing, and delivery of each offer.
 */
import { cutReplyCommentary, droppedReplyCommentary, reofferedReplyCommentary, staleReplyCommentary } from "../openai/prompt.js";
import type { ReofferReason } from "./reply-outbox.js";
import type { Addressee } from "./user-name.js";

/** Facts relevant to wording a first offer or an offer the voice model may not have spoken. */
export interface ReplyFraming {
  readonly text: string;
  readonly saidSince: string;
  readonly askedWith: string;
  readonly user: Addressee;
  readonly agent: string | undefined;
  readonly stale: boolean;
  readonly offer: "first" | ReofferReason;
}

/** Returns the exact commentary for an offer without deciding whether it should be sent. */
export function frameReply({ text, saidSince, askedWith, user, agent, stale, offer }: ReplyFraming): string {
  if (offer === "first") return stale ? staleReplyCommentary(text, saidSince, user, agent) : text;
  if (offer === "dropped") return droppedReplyCommentary(text, askedWith, saidSince, user, agent);
  // A cut outranks stale: the user heard only the start, so the model must be told to say the
  // whole reply again; stale wording alone would read as already said.
  if (offer === "cut") return cutReplyCommentary(text, saidSince, user, agent);
  if (offer === "refused" && !stale && saidSince === "") return text;
  if (stale || offer === "refused") return staleReplyCommentary(text, saidSince, user, agent);
  return reofferedReplyCommentary(text, saidSince, user, agent);
}
