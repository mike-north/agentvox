/**
 * `vox link`: mints a remote (phone) link from the terminal and prints it for the person there.
 *
 * It is a surface command, not a route of its own: the command posts `remoteLink.mint` to
 * `POST /api/surface/commands` as a one-shot `launcher` surface, `{ host: "cli", role:
 * "launcher", id }` with a fresh id per run, exactly as the page's "New remote link" button sends
 * it over its socket. That transport answers on the same request, so the link (whose `#m=`
 * fragment is its key) comes back to this caller only.
 *
 * It is a tool for the human at the terminal, like `vox start` and `vox probe`, with no MCP twin:
 * the CLI refuses Claude Code's inherited agent-tool marker, and the plugin refuses explicit
 * Bash mint calls. Deliberately disguised same-user code can evade those checks; they are not
 * process authentication or a supported programmatic mint path. The CLI writes the link to
 * stdout; its caller controls where that output goes. When that is a terminal, the CLI also draws
 * the link's QR code there (`link-qr.ts`); this module only hands it the link. The separate user-typed
 * `/agentvox:link` deliberately prints an invitation into the session's conversation, with disclosure
 * of history, remote-viewer and model exposure. Refusals and errors never contain a partial link.
 *
 * Exit status: 0 when a link was printed; 1 when no bridge answered or the bridge did not mint
 * one; 2 for a usage error, as for `vox say`.
 *
 * @see ../../../docs/phone-link.md
 * @see ../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands", "Transports")
 */
import { optional } from "./util/optional.js";
import { errorMessage } from "./util/error-message.js";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  bridgeEnvelopeSchema,
  commandResultSchemas,
  userNameSchema,
  type CommandArgs,
  type CommandEnvelope,
  type SurfaceIdentity,
} from "@agtvox/contracts";
import { bridgeNotRunningMessage, isConnectionFailure } from "./bridge-port.js";
import { DEFAULT_PORT } from "./config.js";
import { userNameSetting } from "./core/user-name.js";
import { SURFACE_COMMANDS_PATH } from "./http/commands-api.js";
import { INVALID_MAILBOX_ENDPOINT } from "./mailbox/settings.js";
import { socketFetch } from "./socket-http.js";

/**
 * How long `vox link` waits for the bridge's answer. Longer than `vox say`'s five seconds: a mint
 * presigns several URLs and uploads the phone's page copy to storage before it answers.
 */
const LINK_TIMEOUT_MS = 20_000;

/** Claude tool children inherit this marker. */
export function agentToolEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env["CLAUDECODE"]);
}

export const PHONE_LINK_REFUSAL = "phone links must be requested by typing /agentvox:link yourself in the session.";

/** `vox link --help`. */
export const LINK_HELP = `Usage:
  vox link [options]

Mints a link for one phone call through the running bridge and prints it: the link on a line
of its own, then when it expires. Open it on your phone (or send it to yourself) and the call
starts there. It does what "New remote link" does on the companion page, and needs the bridge
to have remote links turned on when it starts. Set VOX_MAILBOX_BUCKET and AWS_REGION there,
with VOX_MAILBOX_ENDPOINT and VOX_MAILBOX_PROFILE for custom storage as needed. See the phone
link guide.

The link's #m= fragment is its key. Anyone with an unused copy can join and take over the call
before it expires. If it enters a conversation, it stays in conversation history, syncs to remote viewers,
and is visible to the model. For a link in this session's conversation, type /agentvox:link yourself
with the Agent Vox band loaded. Claude is refused when it runs this command or explicitly calls
a mint route. A deliberately disguised call by code running as you can still mint: this is a
limit of same-user processes, not a supported route.

Options:
  --user <name>     name the voice agent calls you on the phone (or set VOX_USER_NAME);
                    without it, "the user"
  --no-qr           print only the link, with no QR code
  --help, -h        this help

When the output is a terminal, a QR code of the link follows it, to scan with your phone's
camera: drawn in the terminal by Kitty, Ghostty, iTerm2 and WezTerm (not inside tmux or
screen), otherwise saved as an image in a private temporary folder whose path is printed.
The image holds the link, so delete it once the call has started. Output to a pipe or a file
is the link text alone.

Exit status: 0 when the link was printed; 1 when no bridge is running on the port or the
bridge did not mint a link, with the reason on stderr; 2 for a usage error.

Environment: VOX_PORT (default ${String(DEFAULT_PORT)}), VOX_USER_NAME
`;

/** A mistake in how `vox link` was called; exits 2 with the usage. */
export class LinkUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkUsageError";
  }
}

/** What `vox link`'s arguments ask for: its help, or a mint naming this user (or nobody). */
export type LinkRequest =
  | { readonly help: true }
  | {
      readonly help: false;
      readonly user: string | null;
      /** Whether the person asked for the link alone, with no QR code (`--no-qr`). */
      readonly noQr: boolean;
      /** Why a configured name was left out, for stderr; absent when nothing was left out. */
      readonly warning?: string;
    };

/**
 * Reads `vox link`'s arguments. The user's name comes from `--user`, else `VOX_USER_NAME`; an
 * empty one names nobody. A `--user` the phone page could not use is a usage error, since it was
 * typed for this link. A configured `VOX_USER_NAME` it could not use never stops the link: it is
 * left out, and `warning` says why.
 */
export function parseLinkArgs(argv: readonly string[], env: NodeJS.ProcessEnv): LinkRequest {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: { user: { type: "string" }, "no-qr": { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      const option = /'([^']+)'/.exec((err as Error).message)?.[1] ?? "";
      throw new LinkUsageError(`link: unknown option ${option}`);
    }
    throw new LinkUsageError(`link: ${errorMessage(err)}`);
  }
  const { values, positionals } = parsed;
  if (values.help === true) return { help: true };
  if (positionals.length > 0) throw new LinkUsageError(`link: unexpected argument: ${positionals.join(" ")}`);
  const noQr = values["no-qr"] === true;
  if (values.user === undefined) {
    const setting = userNameSetting(env["VOX_USER_NAME"], "VOX_USER_NAME");
    return { help: false, user: setting.name, noQr, ...optional({ warning: setting.notUsed }, true) };
  }
  if (values.user.trim() === "") return { help: false, user: null, noQr };
  // The contract's own wording: what was found, and what a name may hold.
  const name = userNameSchema.safeParse(values.user);
  if (!name.success) {
    throw new LinkUsageError(`invalid --user: ${name.error.issues[0]?.message ?? "not a usable name"}`);
  }
  return { help: false, user: name.data, noQr };
}

/** What `vox link` ends with: the text for each stream and the exit status. */
export interface LinkOutcome {
  readonly code: 0 | 1;
  /** The minted link when there is one, for a caller that also draws its QR code. */
  readonly link?: string;
  readonly stdout: string;
  readonly stderr: string;
}

function failure(message: string): LinkOutcome {
  return { code: 1, stdout: "", stderr: `vox: ${message}\n` };
}

/**
 * Asks the bridge on `port` for a remote link naming `user`, and turns its answer into what the
 * person at the terminal sees. Never rejects.
 */
export async function mintLink(port: number, user: string | null, fetchImpl: typeof fetch = socketFetch(port)): Promise<LinkOutcome> {
  const surface: SurfaceIdentity = { host: "cli", role: "launcher", id: `link-${randomUUID()}` };
  const args: CommandArgs<"remoteLink.mint"> = optional({ user }, true);
  const command: CommandEnvelope = { type: "command", id: "mint", name: "remoteLink.mint", args };
  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${String(port)}${SURFACE_COMMANDS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface, command }),
      signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") return failure("Agent Vox did not answer in time");
    if (isConnectionFailure(err)) return failure(bridgeNotRunningMessage(port));
    return failure(`Agent Vox request failed: ${errorMessage(err)}`);
  }
  if (response.status === 404) {
    return failure(
      `Agent Vox on port ${String(port)} has no surface command route (HTTP 404); it is older than this vox, so restart it with this version`,
    );
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    return failure(`Agent Vox refused the request (HTTP ${String(response.status)}): ${detail}`);
  }
  const answer = bridgeEnvelopeSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) return failure("Agent Vox's answer was not a command answer");
  const envelope = answer.data;
  if (envelope.type === "rejected") return refusal(envelope.reason, envelope.message);
  if (envelope.type !== "ack") return failure("Agent Vox's answer was not a command answer");
  const minted = commandResultSchemas["remoteLink.mint"].safeParse(envelope.result);
  if (!minted.success) return failure("Agent Vox acknowledged the mint without a link");
  const { link, expiresAt } = minted.data;
  return {
    code: 0,
    link,
    stdout:
      `${link}\n` +
      `Good for one call; expires at ${expiresAt}.\n` +
      "Anyone with this unused link can join and take over the call until it expires.\n" +
      "If it enters a conversation, it stays in conversation history, syncs to remote viewers, and is visible to the model.\n" +
      "For a link in this session's conversation, type /agentvox:link yourself with the Agent Vox band loaded.\n",
    stderr: "",
  };
}

/** The message for each reason the bridge gives for not minting a link. */
function refusal(reason: string, message: string): LinkOutcome {
  switch (reason) {
    case "unavailable":
      if (message === INVALID_MAILBOX_ENDPOINT) return failure(`remote links are off. ${message}`);
      return failure(
        "remote links are not configured in Agent Vox: start it with VOX_MAILBOX_BUCKET and AWS_REGION set (see the phone link guide)",
      );
    case "not-allowed":
      return failure(
        `this Agent Vox instance does not let the terminal mint links (${message}); it may be older than this vox, so restart it with this version`,
      );
    case "not-allowed-now":
      return failure(`no link minted: ${message}`);
    case "failed":
      return failure(`minting the link failed: ${message}`);
    default:
      return failure(`Agent Vox refused the mint (${reason}): ${message}; it may be older than this vox`);
  }
}
