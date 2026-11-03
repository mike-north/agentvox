/**
 * The envelope a spoken request travels in when it is posted into the Claude Code session, and
 * the inverse that recognises it in a prompt the session reports.
 *
 * Its exact wording is a cross-package contract with the vox plugin: the status band
 * (agent-plugins/vox/hooks/register.tsx) and the voice-etiquette skill recognise a spoken request
 * by its `[agentvox · request <id>]` tag and its `Spoken request from <name>:` line.
 */
import { addressee } from "../core/user-name.js";

/**
 * The prompt envelope posted into Claude Code for a delegated spoken request. The tag reads as
 * the user's own request relayed by Agent Vox (`[agentvox · request <id>]`), not as one agent
 * delegating to another; the id is the GPT-Live delegation id. The request is attributed to the
 * call's user by name when the call carries one (`Spoken request from Ada:`), otherwise to "the
 * user". Kept as a pure function so the exact wording is unit-testable; the plugin's status band
 * and etiquette skill match this tag and the `Spoken request from <name>:` line.
 */
export function renderDelegationEnvelope(delegationId: string, transcript: string, userName: string | null): string {
  return [
    `[agentvox · request ${delegationId}] Spoken request from ${addressee(userName).name}:`,
    `"${transcript.trim()}"`,
    "Reply for voice with the `say` tool, or the `vox say` shell command if the tool is missing (≤2 sentences); anything long or visual goes in the terminal.",
  ].join("\n");
}

/**
 * The envelope's tag as it opens a line: a prompt that carries it anywhere (at its start, or
 * wrapped in another session's relay preamble) is a spoken request entering the session.
 */
const DELEGATION_TAG_RE = /^\[agentvox · request (?<id>[^\]\s]+)\]/m;

/**
 * The delegation id a prompt's envelope tag names, or null when the prompt is not (or does not
 * carry) a spoken request. The inverse of {@link renderDelegationEnvelope}'s tag, used to match
 * a prompt the session reports entering back to the delegation waiting to hear it was taken up.
 */
export function delegationIdOfPrompt(prompt: string): string | null {
  return DELEGATION_TAG_RE.exec(prompt)?.groups?.["id"] ?? null;
}
