/**
 * How an agent is told that a spoken request opens with the rest of an earlier one: one line, the
 * same for every agent, set beside the request's own words. Deciding that a request carries an
 * earlier one on is `core/turns.ts`'s job; where the line goes is each adapter's.
 *
 * Invariant: the note is one line, and what the user said appears in it only inside quotation marks.
 */
import type { RequestContinuation } from "@agtvox/contracts";
import { oneLine } from "../util/text.js";

/** The line that ties a request's first words to the earlier request they carry on. */
export function continuationNote({ requestId, earlierWords, words }: RequestContinuation): string {
  const earlier = earlierWords === undefined ? "" : ` ("${oneLine(earlierWords)}")`;
  return `The words "${oneLine(words)}" carry on the user's earlier request ${requestId}${earlier}, which was handed over without them. Read the two together as one request: do not act on these words alone, and do not redo work already done for it.`;
}
