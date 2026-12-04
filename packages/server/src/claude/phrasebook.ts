/**
 * Claude Code wording for delivery and turn notes. The router chooses when to append a note and
 * supplies only bounded text that is safe for the voice model to repeat.
 */
import type { AgentPhrasebook } from "../bridge/agent-adapter.js";
import { HANDED_OVER_ACK, QUEUED_ACK, STARTED_NOTE } from "./handover-notes.js";

const terminology = {
  name: "Claude",
  sessionName: "Claude Code",
  workspace: "terminal",
  plugin: "plugin",
};

function entryLabel(source: AgentPhrasebook["entrySource"]): string {
  return source === "hook" ? "its UserPromptSubmit hook" : source === "plugin" ? "its plugin" : "its receiving transport";
}

const answerLocation = "the terminal";

export const claudePhrasebook: AgentPhrasebook = {
  name: terminology.name,
  sessionName: terminology.sessionName,
  answerLocation,
  terminology,
  offered: null,
  started: STARTED_NOTE,
  entrySource: "plugin",
  emptyTurn: "Claude finished a turn with no request open",
  entered: (turn) => `taken up in turn ${String(turn)}`,
  entryLabel,
  entryLog: (via, elapsed) => `entered the session ${String(elapsed)} ms after handover, per ${entryLabel(via)}`,
  finishedLog: (said) => `Claude finished (${said ? "spoke a summary" : "said nothing"})`,
  finished: (said, user, excerpt) => {
    if (said) return "Claude finished its turn on this request. What it said is its result; if it asked a question or reported a problem, that is still open.";
    if (excerpt === null) return `Claude finished its turn on this request without a spoken summary. The full answer is in ${answerLocation}. Tell ${user} Claude has finished and the answer is in ${answerLocation}; do not describe its outcome.`;
    return `Claude finished its turn on this request without a spoken summary. The full answer is in ${answerLocation}. It begins: "${excerpt}". Tell ${user} Claude has finished and the answer is in ${answerLocation}; describe the outcome only as far as that excerpt shows it, and offer to summarize if asked.`;
  },
  handover: ({ behind, received }) => {
    const queued = behind && !received;
    return { queued, text: queued ? QUEUED_ACK : HANDED_OVER_ACK };
  },
  repeated: (_requests, behind) => behind ? QUEUED_ACK : HANDED_OVER_ACK,
  idleTimeout: (user) => `The request did not reach Claude Code: the session did not pick it up in time (it may be idle in a window that cannot be woken). Tell ${user} it was not received and offer to try again.`,
};
