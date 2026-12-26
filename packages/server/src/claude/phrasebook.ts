/**
 * Claude Code wording for delivery and turn notes. The router chooses when to append a note and
 * supplies only bounded text that is safe for the voice model to repeat.
 */
import { STOP_PHRASE } from "../openai/trigger-phrases.js";
import type { AgentPhrasebook } from "../bridge/agent-adapter.js";
import { HANDOVER_NOTE_PHRASES, HANDED_OVER_ACK, QUEUED_ACK, STARTED_NOTE } from "./handover-notes.js";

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
  instructions: (user) => ({
    terminalAgent: "Claude",
    stopRule: `If ${user.name} wants the work in the terminal to stop and you decide to stop it, say exactly: "${STOP_PHRASE}." Say it only when you really are stopping that work. Never say it in any other situation, never as an example, and never inside a longer sentence.`,
    permissionRule: `Some actions need ${user.possessive} permission before the terminal side acts. When that happens you will receive specific instructions naming the exact phrases to use. Never approve or deny anything on your own initiative, and never say an approval or denial phrase unless those instructions are active and ${user.name} has clearly answered.`,
    approvalDelegation: `\n- An approval decision from ${user.name} must be relayed to Claude (see the permission rule).`,
    approvalExclusion: "",
    handoverStatus: `Generating <|SpawnThinking|> passes the request to the terminal. It does not do the work and does not record a decision. Until Claude's result arrives the request is in progress, and you do not know how it will turn out.`,
    deliveryStatus: `After each hand-over a note says either that Claude is ${HANDOVER_NOTE_PHRASES.working}, or that the request is ${HANDOVER_NOTE_PHRASES.queued}. A request that was queued gets a later note once Claude ${HANDOVER_NOTE_PHRASES.started}.`,
    queuedStatus: "When it says queued, say so: you are still on earlier work, and you will start this once that is done. Once a note says it has started, say you are on it now.",
    settledContext: "Settled conversation can reach the terminal as context even without a hand-over. Only a hand-over signals a request for work, and its note confirms the request's status.",
    queuedProgress: "If the latest note says the request is queued, say that you are still on earlier work and will start it once that is done.",
    handoverAck: 'Acknowledge the hand-over, not an outcome: one brief line such as "On it.", "Let me look." or "Let me write that down."',
    queuedAck: `your one line says so instead, in the first person: "${HANDOVER_NOTE_PHRASES.queuedAcknowledgement}"`,
    workspace: `a terminal session ${user.name} can also see and type into`,
    detail: "The screen and the terminal carry the detail.",
    summary: "Summarize in one or two sentences and say the detail is on screen or in the terminal.",
  }),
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
