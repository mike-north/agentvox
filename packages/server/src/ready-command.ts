/**
 * `ready`: gets a voice call ready for the asking agent's own session, so the person only has to
 * press Call. It is one of the agent's capabilities, so it exists on both agent surfaces: `vox
 * ready` prints the result and the MCP `ready` tool returns it. Both call {@link readyCall}, so
 * there is one client, one set of words and one way the page is brought up.
 *
 * It exists for sessions whose person cannot press the band's Call or type `/agentvox:vox`, such as
 * a Claude project thread, which hands the person's words to the session as plain text. The person
 * asks the agent for a call; the agent runs `ready`; the bridge binds an idle bridge to the agent's
 * session and the companion page comes up showing Call. Nothing is spent until the person presses
 * Call: `ready` never starts, places, moves or ends a call, and a call up or starting anywhere is
 * left exactly as it is (`busy`, `here`).
 *
 * The session is always the caller's own, read from `CLAUDE_CODE_SESSION_ID` (which Claude Code
 * sets for its Bash tool and MCP servers); neither surface takes a session argument. It asks the
 * bridge on its private socket (`POST /api/tools/ready`) and never falls back to TCP. When the
 * bridge could not raise an existing page tab, this client opens the page in the default
 * browser, on the machine both run on.
 *
 * It does not start a bridge: with none running it says so, and the person starts one.
 *
 * Exit status of `vox ready`: 0 when the call is ready (or already up here); 1 when nothing was
 * readied (busy elsewhere, unknown session, unavailable, no bridge, no session id); 2 for a usage
 * error or a `VOX_PORT` that is not a port.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { readyResultSchema, type ReadyResult } from "@agtvox/contracts";
import { isConnectionFailure } from "./bridge-port.js";
import { companionPageUrl } from "./page-url.js";
import { errorMessage } from "./util/error-message.js";

/** `vox ready --help`. */
export const READY_HELP = `usage: vox ready

Gets a voice call ready for this Claude Code session: binds the Agent Vox bridge here when no call
is up or starting anywhere, and brings up the companion page. It never starts a call; the user
presses Call on the page when they want to talk. Use it only when the user asks for a call.

Exit status: 0 ready, 1 nothing readied (the output says why), 2 usage error.
`;

/** A usage error for `vox ready`: it takes no arguments besides help. */
export class ReadyUsageError extends Error {
  override readonly name = "ReadyUsageError";
}

/** Parses `vox ready`'s arguments: none, or `-h`/`--help`. */
export function parseReadyArgs(argv: readonly string[]): { readonly help: boolean } {
  if (argv.length === 0) return { help: false };
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) return { help: true };
  throw new ReadyUsageError(`ready takes no arguments (got ${argv.join(" ")})`);
}

/**
 * Long enough for the bridge to find the session (its inbox and interrupt checks run commands)
 * and raise a browser tab; short enough that a bridge that never answers is reported promptly.
 */
const READY_TIMEOUT_MS = 15_000;

/** What `ready` did, worded once for both surfaces; `ok` is false when nothing was readied. */
export interface ReadyOutcome {
  readonly ok: boolean;
  readonly text: string;
}

/** How the client reaches its bridge and brings the page up; tests replace both. */
export interface ReadyDeps {
  /** A fetch over the bridge's private socket for `port`. */
  readonly fetch: typeof fetch;
  /** Opens `url` in the user's browser, best effort. */
  readonly open: (url: string) => void;
}

/** The words a person-facing agent relays for each decision; see `readyResultSchema`. */
function describe(result: ReadyResult, opened: string | null): ReadyOutcome {
  switch (result.outcome) {
    case "ready": {
      const page = result.pageRaised ? "The Agent Vox page is in front" : opened === null ? "The Agent Vox page is open" : `Opened the Agent Vox page (${opened})`;
      return { ok: true, text: `Ready: Agent Vox is set to talk to this session (${result.session.label}). ${page}. No call has started; tell the user to press Call there when they want to talk.` };
    }
    case "here":
      return { ok: true, text: "A call is already up or starting in this session; nothing changed." };
    case "busy":
      return {
        ok: false,
        text: `Not readied: a call is ${result.starting ? "starting" : "up"} in ${result.session.label}. Nothing changed. The user can hang that call up first and then ask again.`,
      };
    case "unknown-session":
      return { ok: false, text: `Not readied: Agent Vox can't find this session. ${result.message}` };
    case "unavailable":
      return { ok: false, text: `Not readied: ${result.message}` };
  }
}

/**
 * Asks the bridge on `port` to get a call ready for `sessionId`, opening the page when the bridge
 * could not raise one. `sessionId` null means the caller is not a Claude Code session.
 */
export async function readyCall(port: number, sessionId: string | null, deps: ReadyDeps): Promise<ReadyOutcome> {
  if (sessionId === null) {
    return { ok: false, text: "Not readied: this must run inside a Claude Code session (CLAUDE_CODE_SESSION_ID is not set)." };
  }
  let result: ReadyResult;
  try {
    const res = await deps.fetch(`http://127.0.0.1:${String(port)}/api/tools/ready`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
      signal: AbortSignal.timeout(READY_TIMEOUT_MS),
    });
    if (res.status === 404) {
      return { ok: false, text: "Not readied: the running Agent Vox bridge is older than this vox and has no ready. Ask the user to restart it." };
    }
    if (!res.ok) return { ok: false, text: `Not readied: the bridge answered ${String(res.status)}.` };
    const parsed = readyResultSchema.safeParse(await res.json());
    if (!parsed.success) return { ok: false, text: "Not readied: the bridge's answer was not understood." };
    result = parsed.data;
  } catch (err) {
    if (isConnectionFailure(err)) {
      return { ok: false, text: `Not readied: Agent Vox is not running on port ${String(port)}. Ask the user to start it (vox start), then try again.` };
    }
    return { ok: false, text: `Not readied: ${errorMessage(err)}` };
  }
  let opened: string | null = null;
  if (result.outcome === "ready" && !result.pageRaised) {
    opened = companionPageUrl(port, null);
    deps.open(opened);
  }
  return describe(result, opened);
}
