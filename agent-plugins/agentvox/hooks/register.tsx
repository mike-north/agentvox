/**
 * Agent Vox's session front door: the status band, its Call action, and direct user commands
 * for laptop and phone calls, with explanatory help and actionable errors.
 *
 * Call (and `/agentvox:vox`, which runs the same path, {@link placeCall}) places a laptop call. With no bridge running it starts one bound to this session (the plugin's
 * `scripts/start-bridge.sh`); then it asks the bridge to place the call from this session
 * (`call.place`), and the bridge decides atomically: it binds this session and waits for a page
 * to start the call (`placing`), says the call is already here (`here`), or, when a call is up or
 * starting in another session, changes nothing and names that session (`busy`). Only then does
 * the band ask the person, in one line, whether to hang up there and call from here; a yes sends
 * `call.place` again with that call's id, and the bridge hangs it up exactly as Hang up would
 * (ending the call only, never Claude's work in that session). For `placing` and `here` the band
 * raises the companion page's tab, or opens the page when no tab holds it; the page starts a
 * placed call by itself.
 *
 * Presentation follows the host: the terminal keeps its green live-call stripe, emoji marks
 * and short captions; desktop uses bold green call words, worded state and borderless emoji controls.
 * Every icon uses color emoji presentation; the symbol itself carries its meaning rather than
 * depending on a text tint. Terminal hover words and help explain marks, including warnings,
 * without requiring a pointer; Ready needs no help because its sole action explains itself.
 * The question that would hang up another
 * session's call is always in words, since it decides whether to end that call.
 *
 * The band is a `control` surface of the bridge's surface contract (see ./surface.ts). It has one
 * surface id, made when the module loads, so `/clear` and resume, which change the session id
 * under a running band, do not change who the bridge thinks it is. One one-second tick drives it:
 * it polls `/api/surface/snapshot` every second while the bridge is bound to this session or a
 * press of its own waits, every two seconds while a call is up or starting in any other session
 * (so that session's band shows it promptly), and every five seconds otherwise. Every network call
 * fails fast when no bridge listens, and at most one poll is in flight, so the band never holds
 * Claude Code up. Every request goes through `fetchBridge`, which falls back to `curl` in a
 * session that refuses a hooks module's network traffic (see `bridge-http.ts`).
 *
 * What it draws is the bridge's confirmed state, never the press. Mute and hang-up are `command`
 * envelopes posted with `answer: "poll"`, whose answers arrive in a later poll; such a command
 * stays pending, and is posted again under the same id if its post failed or a later poll did not
 * bring its answer, until it is rejected (the message is toasted) or acked and the band holds the
 * state at the ack's revision. `call.place` and `page.focus` take their answer on the request
 * itself, since what the press does next depends on it. A new bridge run voids the band's cursors
 * and every pending command before its state is drawn.
 *
 * Binding is the person's act, never the band's: `call.place` is sent from a press of Call, Call
 * here or the question's Yes, and from `/agentvox:vox`, and from nowhere else (no tick, poll, state
 * change, session change or session start). The band never sends `session.bind`. The bridge
 * cannot tell a press from any local process that claims the `control` role, so this is the
 * band's own guarantee.
 *
 * The poll also carries, once, the bridge's say outcomes for this exact session (it names itself
 * in a header), and each is written as one dim `$.ui.log` line. That display adds no request, model
 * message or persisted notice; a notice the poll misses is lost, not replayed. See ./say-notices.ts.
 *
 * `/agentvox:link` is a separate direct user command: only the engine's `composer` or `bridge`
 * origin may start the bridge and request an invitation for this session, binding it while idle. Its result is returned as
 * command text and therefore persists in the conversation, syncs to remote viewers and enters
 * model context. The command file can reach the model, so it never mints or asks the model to.
 * No tick, poll, relayed voice delivery or other program-origin message requests an invitation.
 * The model's ordinary Bash calls to the CLI or mint capabilities are refused by a tool guard;
 * this is a visible-call boundary, not authentication against disguised same-user code.
 *
 * It also redraws the user-message rows the bridge posts (spoken requests and resume
 * envelopes) as one short line each, instead of the envelope's tag and instructions to Claude.
 *
 * While the bridge is bound to this session, the module is also how spoken requests get in. It
 * asks the bridge for the next request every second and submits each one as the user's turn,
 * then reports whether the prompt entered. The engine starts a turn for a prompt submitted while
 * the session is idle, and queues one submitted mid-turn. The bridge's own inbox post cannot
 * start a turn in every host: an idle desktop session drops it. While this module polls, the
 * bridge hands each request out here once and never posts it to the inbox too.
 * See docs/superpowers/specs/2026-11-02-idle-session-delivery.md.
 *
 * Context claims and append receipts belong to one binding. A fresh snapshot checks that binding
 * before append, even when the session id stays the same.
 *
 * The call-start token handoff retries an unconfirmed append while the same call remains bound
 * here. Delivery requires the host to confirm it stored the complete hidden user row.
 */
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register, Timer } from "claude-code";

import type { VoiceStatus } from "../types";
import { CANCEL, CONFIRM, ConfirmationButtons } from "./confirmation-buttons";
import { SPINNER_FRAMES, SPINNER_MS, spinnerFrame } from "./spinner";
import { ToggleButton } from "./toggle-button";
import { SESSION_ID_HEADER, formatSayNotice } from "./say-notices";
import { isMintBashCommand, isPickupBashCommand, MINT_TOOL_REFUSAL, PICKUP_TOOL_REFUSAL } from "./mint-tool-guard";
import { REPLY_TOKEN_URL, callStartRow, maskReplyTokens, maskReplyTokensIn } from "./reply-token";
import {
  createBridgeHttp,
  curlArgv,
  curlInit,
  isBridgeUrl,
  isNonessentialRefusal,
  readCurlResult,
  socketCheckArgv,
  socketCheckInit,
  verdictStands,
  type BridgeHttp,
  type BridgeRequest,
  type BridgeResponse,
} from "./bridge-http";
import {
  BRIDGE_ORIGIN,
  BRIDGE_PORT,
  SURFACE_COMMANDS_URL,
  answeredCommand,
  cancelLinkCommand,
  focusPageCommand,
  hangUpCommand,
  pageWasFocused,
  parseAnswer,
  parsePlaceCallResult,
  parseSnapshot,
  placeCallCommand,
  postedCommand,
  setMutedCommand,
  snapshotUrl,
  type AckEnvelope,
  type BandCommand,
  type BridgeState,
  type PollCursor,
  type RejectedEnvelope,
  type SurfaceIdentity,
} from "./surface";
import { parseContextClaim, rememberContextRow, storedContext, type ContextFallbackReason, type ContextRow } from "./context-delivery";

import {
  PHONE_LINK_ORIGIN_REFUSAL,
  isDirectUserCommand,
  parsePhoneLinkResult,
  phoneLinkCommand,
  phoneLinkText,
} from "./phone-link-command";

/** Spoken-request handoff (packages/server src/http/requests-api.ts). */
const SESSION_REPORT_URL = `${BRIDGE_ORIGIN}/api/session-report`;
const REQUEST_CLAIM_URL = `${BRIDGE_ORIGIN}/api/requests/claim`;
const REQUEST_DELIVERED_URL = `${BRIDGE_ORIGIN}/api/requests/delivered`;
const SESSION_RETIREMENT_URL = `${BRIDGE_ORIGIN}/api/session-retirement`;
const REQUEST_DROPPED_URL = `${BRIDGE_ORIGIN}/api/requests/dropped`;
/** The session claims and acknowledges hidden conversation rows on their own routes. */
const CONTEXT_CLAIM_URL = `${BRIDGE_ORIGIN}/api/context/claim`;
const CONTEXT_RECEIPT_URL = `${BRIDGE_ORIGIN}/api/context/receipt`;
const CONTEXT_FALLBACK_URL = `${BRIDGE_ORIGIN}/api/context/fallback`;
/**
 * Whether the band draws its line in every session with the plugin, even while no bridge runs
 * (the ready band, Begin voice call). This is a default the maintainer may overrule: set it to false and,
 * with no bridge answering and no press under way, the band draws nothing, as it used to.
 */
const BAND_ALWAYS_SHOWN = true;
/**
 * The band's one clock. Each tick polls when a poll is due and, while bound here, asks for a
 * spoken request. Claude Code's clock offers a fixed `every`, not a timeout that could be
 * rescheduled, so the slower cadences skip ticks rather than using a second timer.
 */
const TICK_MS = 1000;
/**
 * How often a band bound to this session polls, and how often it asks for a spoken request. It
 * must stay well inside the bridge's attach window (four seconds), or the bridge decides nobody
 * is claiming and posts to the inbox instead.
 */
const BOUND_POLL_MS = 1000;
/**
 * How often any other band polls while a call is up or starting in some session, so that it shows
 * `On a call in <session>` within about two seconds. Only the few minutes a call lasts pay it.
 */
const CALL_ELSEWHERE_POLL_MS = 2000;
/** How often any other band polls: cheap, since every session with the plugin runs a band. */
const IDLE_POLL_MS = 5000;
/**
 * How long the start script may run: it waits up to about 15 s for the bridge to answer, plus the
 * time to find `vox`. Past this the press says Agent Vox did not start.
 */
const START_TIMEOUT_MS = 25_000;
/** Where the start script tells the bridge to log, for the press's "did not start" line. */
const SERVER_LOG = "~/.agentvox/server.log";
/** The bridge's limit on a dropped request's reason. */
const DROP_REASON_MAX = 500;
/** Mute toggle faces on every surface: the face shows the call's current state, and a press
 * switches to the other one. */
const MIC_ON = "🎙️";
const MIC_OFF = "🔇";
/** The terminal's caption beside the green phone: a call is up on this session. */
const VOICE_ACTIVE_CAPTION = "Voice active";
/**
 * The live-call green: a full terminal stripe or bold desktop call words, only for a call up here.
 * Every other state gets no live background. A raw color keeps this meaning independent of the
 * host theme or terminal palette; the surrounding frame still belongs to Claude Code.
 */
const LIVE_STRIPE_BACKGROUND = "rgb(46,160,67)";
/**
 * Word ink on the live green background. Black keeps about 6:1 contrast in any theme. Emoji
 * retain their own colors; this ink does not carry or change the emoji's state meaning.
 */
const LIVE_STRIPE_INK = "black";
/** A live call here: the green circle carries live state, the receiver identifies a call. */
const PHONE = "🟢📞";
/**
 * Where a mark shows something under way (an action or connection pending, not agent work): the
 * spinner's place in its face, drawn as the spinner's current frame.
 */
const BUSY = SPINNER_FRAMES[0];
/** A distinct stop control, never the same face as the live-call status. */
const HANG_UP = "🛑";
/** The terminal face for retiring an unconsumed link, distinct from ending a call. */
const CANCEL_LINK = "❌";
/** Help makes the terminal face explicit; closing a QR window does not retire a link. */
const CANCEL_LINK_HELP = `${CANCEL_LINK}  Cancel link: prevent this phone link from taking the call`;
/** The go-to-voice control's face on every surface: a speaking head, for "take me to the voice
 * conversation". */
const GO_TO_VOICE = "🗣️";
/** The Call button's face: a telephone receiver, for "place a call". */
const CALL = "📞";
/**
 * The qualified command remains available even when another plugin owns the global shortcut.
 * Both names take the Call path without spending a model turn.
 */
const VOICE_COMMAND = "agentvox:vox";
/**
 * A command file provides the namespaced name. Its body can reach the model, so it is harmless
 * help only; this hook owns minting and checks the engine's origin before any bridge request.
 */
const LINK_COMMAND = "agentvox:link";
/** The unqualified shortcut registered only when the host grants its name. */
const GLOBAL_VOICE_COMMAND = "vox";

/**
 * Who this band is to the bridge, for as long as the module is loaded: the same across `/clear`
 * and resume, new on a reload. It is the band's one identity on every transport it uses.
 */
const BAND_SURFACE: SurfaceIdentity = {
  host: "claude-code",
  role: "control",
  id: `band-${crypto.randomUUID()}`,
};

const status = atom({ plugin: "agentvox", key: "status" } as const, null);

/** How many frames the spinner has advanced: it moves only while the band shows something under way. */
const spinnerStep = atom({ plugin: "agentvox", key: "spinnerStep" } as const, 0);

/** A spoken request the bridge handed this session: its delegation id and the envelope to submit. */
interface SpokenRequest {
  id: string;
  text: string;
  context?: { rows: ContextRow[]; fallback: string };
}

/** The request in a claim answer (`{ request: { id, text } | null }`), or null for none or a malformed answer. */
function parseClaim(text: string): SpokenRequest | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || !("request" in value)) return null;
    const request: unknown = value.request;
    if (typeof request !== "object" || request === null) return null;
    if (!("id" in request) || !("text" in request)) return null;
    const { id, text: envelope } = request;
    if (typeof id !== "string" || typeof envelope !== "string") return null;
    if (!("context" in request)) return { id, text: envelope };
    const context = request.context;
    if (typeof context !== "object" || context === null || !("fallback" in context) || typeof context.fallback !== "string" ||
      !("rows" in context) || !Array.isArray(context.rows) || context.rows.length === 0) return null;
    const rows: ContextRow[] = [];
    for (const row of context.rows as unknown[]) {
      if (typeof row !== "object" || row === null || !("id" in row) || typeof row.id !== "string" || !("text" in row) || typeof row.text !== "string") return null;
      rows.push({ id: row.id, text: row.text });
    }
    return { id, text: envelope, context: { rows, fallback: context.fallback } };
  } catch {
    return null;
  }
}

/** A command of the band's that the bridge has not yet answered, or whose effect it has not yet shown. */
interface PendingCommand {
  readonly command: BandCommand;
  /**
   * How many polls had started when the bridge accepted the post; null until a post is accepted.
   * The bridge queues an answer before it accepts the post, so a poll started after this one
   * that brings no answer means the answer was lost, and the command is posted again.
   */
  acceptedAfterPoll: number | null;
  /** The ack, once it arrived; the command stays pending until the band holds `rev`. */
  ack: { readonly rev: number } | null;
}

/** What a press of Call (or `/agentvox:vox`) is doing or left behind, in the band alone. */
interface Press {
  calling: VoiceStatus["calling"];
  question: VoiceStatus["question"];
  callError: string | null;
  helpOpen: boolean;
}

/**
 * Observed delivery during one uninterrupted live-call segment. The snapshot has no live call
 * identity, so reconnecting or crossing an observed call/session boundary takes a fresh baseline.
 * Already-delivered baseline ids are not evidence of delivery in this call. A baseline queued id
 * can qualify later if its transition to delivered is observed while the call remains live.
 */
interface ReceiptEvidence {
  readonly sessionId: string | null;
  readonly deliveries: ReadonlyMap<string, BridgeState["agent"]["requests"][number]["delivery"]>;
  readonly sent: ReadonlySet<string>;
}

/** The band's link to the bridge: what it holds, what it has processed, what it waits for. */
interface BandLink {
  /** Rows this plugin saw stored unchanged, keyed by their binding-specific delivery ids. */
  readonly contextRows: Map<string, string>;
  /** Invalidates receipts and pending appends when the conversation's retained context changes. */
  contextGeneration: number;
  /** Main-conversation compactions still deciding which rows survive. */
  contextCompactions: number;
  /** Per-request receipt evidence from this uninterrupted observation of a live call. */
  receipt: ReceiptEvidence | null;
  /** The last state read, with the run and revision it belongs to; null before the first. */
  held: { readonly run: string; readonly rev: number; readonly state: BridgeState } | null;
  /** The highest answer sequence processed in `held.run`. */
  seen: number;
  /** Whether the last poll got a well-formed snapshot; null before any poll ended. */
  reachable: boolean | null;
  /** Commands waiting for the bridge, by command id, oldest first. */
  readonly pending: Map<string, PendingCommand>;
  /** The Call press under way, or the question or error it left. */
  readonly press: Press;
  /** When the last poll started (the clock's milliseconds); null before the first. */
  lastPollAt: number | null;
  /** How many polls have started. */
  pollsStarted: number;
  /** Whether a poll is in flight; one at a time, so a slow bridge cannot stack them. */
  polling: boolean;
  /** Whether requests reach the bridge by `$.http.fetch` or by `curl`; see `fetchBridge`. */
  readonly http: BridgeHttp;
  /** The clock turning the spinner, running only while the band shows something under way. */
  spinner: Timer | null;
  /** The conversation and bridge run for which a private inbox report was accepted. */
  reported: { readonly sessionId: string; readonly run: string } | null;
  /** Whether one report is in flight. */
  reporting: boolean;
  /** Serializes counter updates shared by this socket's reports and retirements. */
  reportQueue: Promise<void>;
  reportPrune: Promise<void>;
  /** The reply-token handoff to this session's main conversation; see {@link handOverToken}. */
  readonly token: TokenHandoff;
}

/**
 * Where the band stands in handing the live call's reply token to this session's main
 * conversation. A row is owed once per token the band sees a live call bound here hold (`new`): a
 * new call, a call replaced in place (the phone taking over), a bind to another session and back.
 * It is owed again after the main conversation is compacted (`again`), since the summary drops it.
 */
interface TokenHandoff {
  /** The session the band last saw bound here with a call live; null while it sees no such call. */
  seen: string | null;
  /**
   * The public number of the token that call held when last seen (`call.tokenGeneration`); null
   * while no such call is seen, or from a bridge that does not send it (which then hands over
   * once per call it sees go live, as before).
   */
  generation: number | null;
  /** The pending handoff, with a distinct identity for each call transition or compaction. */
  owed: { readonly kind: "new" | "again" } | null;
  /** Prevents overlapping handoffs while a bridge answer or host receipt is pending. */
  asking: boolean;
  /**
   * The last row confirmed stored, cached in memory to deduplicate handoffs when the same call
   * comes back into view.
   */
  appendedRow: string | null;
}

/** Which remote-link wording the state calls for, where remote links are configured. */
function remoteLinkOf(state: BridgeState): VoiceStatus["remoteLink"] {
  if (!state.features.remoteLinks) return "none";
  if (state.call.phase !== "idle" && state.call.media === "phone") return "joined";
  return state.remoteLink != null ? "pending" : "none";
}

/** Where the bridge's call is, in the band's terms. */
function callOf(state: BridgeState): VoiceStatus["call"] {
  switch (state.call.phase) {
    case "awaiting-rejoin":
      return "reconnecting";
    case "connecting":
      return "connecting";
    case "live":
    case "ending":
      return "live";
    case "idle":
      if (state.call.placement === null) return "none";
      return state.call.placement.status === "waiting" ? "placing" : "lapsed";
  }
}

/**
 * Folds delivery evidence from consecutive live snapshots. Session-wide activity is sticky and
 * can belong to unrelated work, so only per-id taken-up/answered delivery confirms receipt.
 * A call ending and restarting wholly between polls cannot be distinguished by this wire model.
 */
function observeReceipt(
  previous: ReceiptEvidence | null,
  state: BridgeState,
): ReceiptEvidence | null {
  if (state.call.phase !== "live" || state.session === null || !state.session.reachable)
    return null;
  const deliveries = new Map(state.agent.requests.map((request) => [request.id, request.delivery]));
  if (previous === null || previous.sessionId !== state.session.id) {
    return { sessionId: state.session.id, deliveries, sent: new Set() };
  }
  const sent = new Set(previous.sent);
  for (const request of state.agent.requests) {
    const before = previous.deliveries.get(request.id);
    if (request.delivery === "delivered" && (before === undefined || before === "queued"))
      sent.add(request.id);
    if (request.delivery === "taken-up" || request.delivery === "answered") sent.delete(request.id);
  }
  if (state.agent.lastEnded !== null) sent.delete(state.agent.lastEnded.id);
  return { sessionId: state.session.id, deliveries, sent };
}

/**
 * Known reachability/delivery failures keep their warning. Uncertainty needs a delivery observed
 * in this live call segment that still lacks per-id receipt confirmation; a call start, queued
 * request, old delivered baseline or unrelated session activity supplies no such evidence.
 */
function healthOf(state: BridgeState, receipt: ReceiptEvidence | null): VoiceStatus["health"] {
  const session = state.session;
  if (session === null) return null;
  if (!session.reachable) return { text: "Claude's session isn't answering", known: true };
  if (state.agent.requests.length === 0) {
    const ended = state.agent.lastEnded?.delivery;
    if (ended === "undelivered") return { text: "Claude didn't receive your last request", known: true };
    // Claude had it, then its session went away mid-turn: it was received, perhaps not finished.
    if (ended === "unfinished") return { text: "Your last request may not have finished", known: true };
    // A move from another session withdrew that session's last request there, so it never ran;
    // named by the label the band shows that session by elsewhere.
    const moved = state.agent.movedFrom;
    if (moved?.status === "withdrawn") return { text: `Claude didn't receive your last request in ${moved.label}`, known: true };
  }
  if (
    state.agent.requests.some(
      (request) => request.delivery === "delivered" && receipt?.sent.has(request.id),
    )
  ) {
    return { text: "Can't tell yet whether Claude is receiving your requests", known: false };
  }
  return null;
}

/**
 * The note for a request the move from another session left handed over there: nothing went wrong,
 * so it is no health warning. Shown only with nothing in flight here, like the warnings.
 */
function requestElsewhereOf(state: BridgeState): string | null {
  const moved = state.agent.movedFrom;
  if (state.agent.requests.length > 0 || moved?.status !== "handed-over") return null;
  return `Your last request is still with ${moved.label}: Claude picks it up there after its current work`;
}

/** What the band draws for `link`, seen from the session `sessionId`. */
function viewOf(link: BandLink, sessionId: string): VoiceStatus {
  const names = [...link.pending.values()].map((p) => p.command.name);
  const press = {
    mutePending: names.includes("call.setMuted"),
    hangUpPending: names.includes("call.hangUp"),
    calling: link.press.calling,
    question: link.press.question,
    callError: link.press.callError,
    helpOpen: link.press.helpOpen,
  };
  if (link.reachable !== true || link.held === null) {
    return {
      reachable: false,
      voiceMissing: [],
      boundLabel: null,
      boundHere: false,
      call: "none",
      muted: false,
      pendingTool: null,
      remoteLink: "none",
      health: null,
      requestElsewhere: null,
      ...press,
    };
  }
  const { state } = link.held;
  const placement = state.call.placement;
  const boundHere = placement?.status === "waiting" && placement.sessionId !== undefined
    ? placement.sessionId === sessionId : state.session !== null && state.session.id === sessionId;
  const lapsedFor = placement?.sessionId;
  const lapsedHere = lapsedFor === undefined ? boundHere : lapsedFor === sessionId;
  const call = callOf(state);
  return {
    reachable: true,
    voiceMissing: [...state.features.voice.missing],
    boundLabel: state.session?.label ?? null,
    boundHere,
    call: call === "lapsed" && !lapsedHere ? "none" : call,
    ...(state.call.rejoinLimited === true && state.call.rejoinUntil !== undefined
      ? { rejoinLimitedUntil: state.call.rejoinUntil } : {}),
    ...(state.call.dropped === undefined ? {} : { dropped: state.call.dropped }),
    muted: state.muted,
    pendingTool: state.permission?.toolName ?? null,
    remoteLink: remoteLinkOf(state),
    health: boundHere ? healthOf(state, link.receipt) : null,
    requestElsewhere: boundHere ? requestElsewhereOf(state) : null,
    ...press,
  };
}

/** Writes what the band draws, if it changed. Before any poll has ended the band draws nothing. */
async function publish($: EngineInterface, link: BandLink): Promise<void> {
  if (link.reachable === null && link.press.calling === null) return;
  const fresh = viewOf(link, await $.session.id());
  const previous = await read($, status);
  if (JSON.stringify(previous) !== JSON.stringify(fresh)) await update($, status, () => fresh);
}

/**
 * Makes `request` of `url` on the bridge: with `$.http.fetch`, or with `curl` once the host has
 * refused a fetch because nonessential traffic is disabled (see `bridge-http.ts`). Rejects when
 * the bridge cannot be reached, and when its socket might not be the user's own; `recheckSocket`
 * asks for that to be established now rather than taken from a recent check.
 */
async function fetchBridge(
  $: EngineInterface,
  link: BandLink,
  url: string,
  request: BridgeRequest = {},
  recheckSocket = false,
): Promise<BridgeResponse> {
  if (!isBridgeUrl(url)) return $.http.fetch(url, { ...request });
  const home = await $.env.get("HOME");
  if (home === undefined || home === "") throw new Error("HOME is unavailable");
  const socketPath = `${home}/.agentvox/run/${String(BRIDGE_PORT)}.sock`;
  if (!(await socketIsPrivate($, link, home, recheckSocket))) throw new Error("the bridge's socket is not private to this user");
  if (link.http.viaCurl) return curlBridge($, url, request, socketPath);
  try {
    // Port zero has no TCP listener. An engine that ignores socketPath therefore cannot send a
    // session handoff to an unrelated process on the bridge's public port.
    const socketUrl = url.replace(BRIDGE_ORIGIN, "http://127.0.0.1:0");
    return await $.http.fetch(socketUrl, { ...request, socketPath });
  } catch (err) {
    if (!isNonessentialRefusal(err)) throw err;
    link.http.viaCurl = true;
    return curlBridge($, url, request, socketPath);
  }
}

/**
 * Whether only the user could have put the bridge's socket where it is (see `bridge-http.ts`), from
 * a check that still stands unless `recheck` is set. Rejects where processes cannot run.
 */
async function socketIsPrivate($: EngineInterface, link: BandLink, home: string, recheck: boolean): Promise<boolean> {
  const now = await $.clock.now();
  const known = link.http.socketVerdict;
  if (!recheck && verdictStands(known, now)) return known.isPrivate;
  const result = await $.process.run(socketCheckArgv($.plugin.root, BRIDGE_PORT), socketCheckInit(home));
  const isPrivate = result.exitCode === 0;
  link.http.socketVerdict = { isPrivate, at: now };
  return isPrivate;
}

/** Makes `request` of `url` on the bridge with `curl`; rejects where processes cannot run. */
async function curlBridge(
  $: EngineInterface,
  url: string,
  request: BridgeRequest,
  socketPath: string,
): Promise<BridgeResponse> {
  return readCurlResult(await $.process.run(curlArgv(url, request, socketPath), curlInit(request)));
}

/**
 * Posts a pending command for a later poll's answer. Resolves whether the bridge accepted it; one
 * it did not stays pending for the next tick to post again.
 */
async function post($: EngineInterface, link: BandLink, pending: PendingCommand): Promise<boolean> {
  try {
    const res = await fetchBridge($, link, SURFACE_COMMANDS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(postedCommand(BAND_SURFACE, pending.command)),
    });
    if (!res.ok) return false;
    pending.acceptedAfterPoll = link.pollsStarted;
    return true;
  } catch {
    return false;
  }
}

/** Sends a command from a press: pending from now until the bridge answers it. */
async function send($: EngineInterface, link: BandLink, command: BandCommand): Promise<void> {
  const pending: PendingCommand = { command, acceptedAfterPoll: null, ack: null };
  link.pending.set(command.id, pending);
  await post($, link, pending);
  await publish($, link);
}

/** Posts again every pending command whose post failed or whose answer a later poll did not bring. */
async function retry($: EngineInterface, link: BandLink): Promise<void> {
  for (const pending of [...link.pending.values()]) {
    if (pending.ack === null && pending.acceptedAfterPoll === null) await post($, link, pending);
  }
}

/**
 * Sends `command` and takes its answer on the same request. A lost answer is asked for once more
 * under the same id, which the bridge answers with the same outcome rather than running it twice.
 * Null when no bridge gives a well-formed answer.
 */
async function ask(
  $: EngineInterface,
  link: BandLink,
  command: BandCommand,
): Promise<AckEnvelope | RejectedEnvelope | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetchBridge($, link, SURFACE_COMMANDS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(answeredCommand(BAND_SURFACE, command)),
      });
      const answer = res.ok ? parseAnswer(res.text) : null;
      if (answer !== null) return answer;
    } catch {
      // No bridge, or it went away mid-answer; asked once more, then given up on.
    }
  }
  return null;
}

/** Forgets receipts whenever their conversation or binding can no longer establish them. */
function invalidateContext(link: BandLink): void {
  link.contextGeneration += 1;
  link.contextRows.clear();
}

/**
 * A direct user command returns its invitation on this request only. It is never queued in
 * the band's state, polled, logged or retried. The caller sees a specific refusal or failure
 * instead of falling through to a model turn that could attempt the mint itself.
 */
async function makePhoneLink($: EngineInterface, link: BandLink, origin: unknown): Promise<string> {
  if (!isDirectUserCommand(origin)) return PHONE_LINK_ORIGIN_REFUSAL;
  try {
    const sessionId = await $.session.id();
    const notStarted = await prepareAgentVox($, link, sessionId);
    if (notStarted !== null) return `Can't make a phone link: ${notStarted}`;
    if (link.reachable !== true) return "Can't make a phone link: no Agent Vox bridge answered. Start Agent Vox, then try again.";
    const command = phoneLinkCommand(crypto.randomUUID(), sessionId);
    const response = await fetchBridge($, link, SURFACE_COMMANDS_URL, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(answeredCommand(BAND_SURFACE, command)),
    });
    if (!response.ok) return `Can't make a phone link: Agent Vox refused the request (HTTP ${String(response.status)}).`;
    const answer = parseAnswer(response.text);
    if (answer?.type === "rejected") return `Can't make a phone link: ${answer.message}`;
    const minted = answer?.type === "ack" ? parsePhoneLinkResult(answer.result) : null;
    if (minted === null) return "Can't make a phone link: Agent Vox returned an invalid answer.";
    return phoneLinkText(minted);
  } catch {
    return "Can't make a phone link: no Agent Vox bridge answered. Start Agent Vox, then try again.";
  }
}

/**
 * Reads the snapshot and folds it into the link: the state, then the answers, then which
 * pending commands have taken effect.
 */
async function poll($: EngineInterface, link: BandLink): Promise<void> {
  if (link.polling) return;
  link.polling = true;
  link.pollsStarted += 1;
  const started = link.pollsStarted;
  link.lastPollAt = await $.clock.now();
  try {
    const cursor: PollCursor | null =
      link.held === null ? null : { run: link.held.run, since: link.held.rev, seen: link.seen };
    let snapshot = null;
    // Read before the request: the session this poll speaks for is the one its notices belong to.
    const pollSession = await $.session.id();
    try {
      const res = await fetchBridge($, link, snapshotUrl(BAND_SURFACE, cursor), {
        headers: { "x-agentvox-call-drop": "1", "x-agentvox-token-generation": "1", "x-agentvox-rejoin": "1", [SESSION_ID_HEADER]: pollSession },
      });
      snapshot = res.ok ? parseSnapshot(res.text) : null;
    } catch {
      snapshot = null;
    }
    if (snapshot === null) {
      link.reachable = false;
      link.receipt = null;
      return;
    }
    const previousRun = link.held?.run;
    const previousSession = link.held?.state.session;
    if (link.held?.run !== snapshot.run) {
      if (previousRun !== undefined) invalidateContext(link);
      // A new bridge run: nothing the band held or waited for means anything to it.
      link.held = null;
      link.receipt = null;
      link.seen = 0;
      link.pending.clear();
      link.press.question = null;
      link.token.seen = null;
    }
    if (snapshot.state !== undefined) {
      link.held = { run: snapshot.run, rev: snapshot.rev, state: snapshot.state };
    }
    if (link.held === null) {
      // The bridge left the state out although the band holds none; ask afresh next time.
      link.reachable = false;
      link.receipt = null;
      return;
    }
    const currentSession = link.held.state.session;
    if (previousRun === link.held.run && (previousSession?.id !== currentSession?.id ||
      previousSession?.bindingGeneration !== currentSession?.bindingGeneration)) invalidateContext(link);
    link.receipt = observeReceipt(link.receipt, link.held.state);
    link.reachable = true;
    observeTokenCall(link.token, link.held.state, pollSession);
    // Say notices ride this poll, once: draw those for this session, still the one that polled.
    for (const notice of snapshot.notices ?? []) {
      if (notice.sessionId === pollSession && link.held.state.session?.id === pollSession &&
        (await $.session.id()) === pollSession) {
        $.ui.log(formatSayNotice(notice));
      }
    }
    for (const { seq, envelope } of snapshot.answers) {
      if (seq <= link.seen) continue;
      link.seen = seq;
      const pending = link.pending.get(envelope.commandId);
      if (pending === undefined) continue;
      if (envelope.type === "rejected") {
        link.pending.delete(envelope.commandId);
        $.ui.toast(envelope.message);
      } else {
        pending.ack = { rev: envelope.rev };
      }
    }
    for (const [id, pending] of [...link.pending]) {
      if (pending.ack !== null) {
        if (pending.ack.rev <= link.held.rev) link.pending.delete(id);
      } else if (pending.acceptedAfterPoll !== null && started > pending.acceptedAfterPoll) {
        pending.acceptedAfterPoll = null;
      }
    }
    // A question about another session's call is moot once no call is up or starting anywhere.
    const { call } = link.held.state;
    if (call.phase === "idle" && call.placement?.status !== "waiting") link.press.question = null;
  } finally {
    link.polling = false;
    await publish($, link);
  }
}

/**
 * Notes, from a fresh snapshot, whether a call-start row is owed: one is owed each time the band
 * sees a live call bound to `sessionId` hold a token it has not handed over, either because it
 * starts seeing such a call (a new call, a re-bind here, a new session id after `/clear`) or
 * because the call's token number changed while it stayed live (a replacing call, the phone
 * taking over). None is owed while it sees no such call. A poll that failed changes nothing.
 */
function observeTokenCall(token: TokenHandoff, state: BridgeState, sessionId: string): void {
  const seen = state.call.phase === "live" && state.session?.id === sessionId ? sessionId : null;
  const generation = seen === null ? null : (state.call.tokenGeneration ?? null);
  if (seen === null) {
    token.owed = null;
  } else if (seen !== token.seen || generation !== token.generation) {
    token.owed = { kind: "new" };
  }
  token.seen = seen;
  token.generation = generation;
}

/**
 * Hands the live call's reply token to this session's main conversation, when a row is owed: asks
 * the bridge for the call-start row and appends it as a hidden user row without starting a turn.
 * A bridge without the route (404), one with no live call for this session, and a malformed answer
 * each end the attempt silently. An unreachable bridge or unconfirmed append leaves the row owed
 * for the next tick. Nothing is appended if the session moved on while the band asked.
 * @see ../../../docs/superpowers/specs/2026-11-09-reply-token.md ("How the mod gets the token")
 */
async function handOverToken($: EngineInterface, link: BandLink): Promise<void> {
  const { token } = link;
  const owed = token.owed;
  const sessionId = token.seen;
  if (owed === null || sessionId === null || token.asking) return;
  token.asking = true;
  try {
    const res = await fetchBridge($, link, REPLY_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    const row = res.ok ? callStartRow(res.text) : null;
    const needsAppend = row !== null && (owed.kind === "again" || row !== token.appendedRow);
    if (needsAppend && (await $.session.id()) === sessionId && token.seen === sessionId && token.owed === owed) {
      const receipt = await $.session.append({ message: { type: "user", content: [{ type: "text", text: row }] } });
      if (!storedContext(receipt, row)) {
        return;
      }
      token.appendedRow = row;
    }
    // A newer call or compaction can owe another row while this handoff is in flight.
    if (token.owed === owed) {
      token.owed = null;
    }
  } catch {
    // The bridge went away mid-request, or the session refused the row; a later tick decides again.
  } finally {
    token.asking = false;
  }
}

/**
 * How often the band polls now: each second while the bridge is bound to this session or a press
 * waits, every two seconds while a call is up or starting in another session, else every five.
 */
async function pollEvery($: EngineInterface, link: BandLink): Promise<number> {
  if (link.pending.size > 0 || link.press.calling !== null) return BOUND_POLL_MS;
  const state = link.reachable === true ? link.held?.state : undefined;
  if (state === undefined) return IDLE_POLL_MS;
  if (state.session !== null && state.session.id === (await $.session.id())) return BOUND_POLL_MS;
  const callAnywhere = state.call.phase !== "idle" || state.call.placement?.status === "waiting";
  return callAnywhere ? CALL_ELSEWHERE_POLL_MS : IDLE_POLL_MS;
}

/**
 * One tick of the band's clock: poll when due, post again what is owed, else just redraw what
 * a session change (a /clear, a resume) alters.
 */
async function tick($: EngineInterface, link: BandLink): Promise<void> {
  const now = await $.clock.now();
  const due = link.lastPollAt === null || now - link.lastPollAt >= (await pollEvery($, link));
  if (due) {
    await poll($, link);
    await retry($, link);
  } else {
    await publish($, link);
  }
}

/** A socket's sequence survives reloads and PID reuse; old dead sockets age out after a day. */
const REPORT_COUNTER_PREFIX = "report-seq:";
const REPORT_COUNTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Prunes only old counters whose sockets are absent, never the current socket's counter. */
async function pruneReportCounters($: EngineInterface): Promise<void> {
  try {
    const current = await $.env.get("CLAUDE_CODE_MESSAGING_SOCKET");
    if (!current) return;
    const now = await $.clock.now();
    for (const key of await $.store.keys()) {
      if (!key.startsWith(REPORT_COUNTER_PREFIX)) continue;
      const socket = key.slice(REPORT_COUNTER_PREFIX.length);
      if (socket === current) continue;
      const value = await $.store.get(key);
      if (typeof value !== "object" || value === null || !("updatedAt" in value) ||
          typeof value.updatedAt !== "number" || now - value.updatedAt <= REPORT_COUNTER_MAX_AGE_MS) continue;
      if (!(await $.fs.exists(socket))) await $.store.delete(key);
    }
  } catch { /* Pruning is optional; allocating the next sequence must still succeed. */ }
}

/** Allocates in invocation order even when report and retirement overlap on host calls. */
function nextReportSequence($: EngineInterface, link: BandLink): Promise<{ socketPath: string | undefined; sequence: number | undefined }> {
  const run = link.reportQueue.then(async () => {
    await link.reportPrune;
    let socketPath: string | undefined;
    try { socketPath = await $.env.get("CLAUDE_CODE_MESSAGING_SOCKET"); } catch { return { socketPath: undefined, sequence: undefined }; }
    if (!socketPath) return { socketPath, sequence: undefined };
    const key = `${REPORT_COUNTER_PREFIX}${socketPath}`;
    const previous = await $.store.get(key);
    let seq = 0;
    if (previous !== undefined) {
      if (typeof previous !== "object" || previous === null || !("seq" in previous) ||
          typeof previous.seq !== "number" || !Number.isSafeInteger(previous.seq) || previous.seq < 0) throw new Error("Invalid session report counter");
      seq = previous.seq;
    }
    if (seq >= Number.MAX_SAFE_INTEGER) throw new Error("Session report counter exhausted");
    const sequence = seq + 1;
    await $.store.set(key, { seq: sequence, updatedAt: await $.clock.now() });
    return { socketPath, sequence };
  });
  link.reportQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** Reports this main session's private inbox without putting credentials in surface commands. */
async function reportSession($: EngineInterface, link: BandLink): Promise<"reported" | "unsupported" | "failed"> {
  try {
    const [sessionId, { socketPath, sequence }] = await Promise.all([$.session.id(), nextReportSequence($, link)]);
    let token: string | undefined;
    try { token = await $.env.get("CLAUDE_CODE_MESSAGING_TOKEN"); } catch { /* Unsupported hosts can still use the listing. */ }
    const cwd = await $.session.cwd();
    const result = await fetchBridge($, link, SESSION_REPORT_URL, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, cwd, socketPath, token, sequence }),
    }, true);
    if (result.status === 501) {
      if (link.held !== null && (await $.session.id()) === sessionId) link.reported = { sessionId, run: link.held.run };
      return "unsupported";
    }
    if (!result.ok || link.held === null || (await $.session.id()) !== sessionId) return "failed";
    link.reported = { sessionId, run: link.held.run };
    return "reported";
  } catch { return "failed"; }
}

/** The companion page's address, naming the call's user when `VOX_USER_NAME` is set. */
async function pageUrl($: EngineInterface): Promise<string> {
  const user = await $.env.get("VOX_USER_NAME");
  return user === undefined || user === "" ? `${BRIDGE_ORIGIN}/` : `${BRIDGE_ORIGIN}/?user=${encodeURIComponent(user)}`;
}

/**
 * Brings the companion page forward: the bridge raises the tab that already shows it (one tab per
 * call), and only when no tab takes focus is the page opened in the browser. When neither works
 * the band says where the page is. Resolves what happened.
 */
async function showPage(
  $: EngineInterface,
  link: BandLink,
): Promise<"raised" | "opened" | "failed"> {
  const answer = await ask($, link, focusPageCommand(crypto.randomUUID()));
  if (answer?.type === "ack" && pageWasFocused(answer.result)) return "raised";
  const url = await pageUrl($);
  if (answer === null) {
    // No bridge answered, so a page opened now would only show an error.
    $.ui.toast(`Open ${url} in your browser once Agent Vox is running`);
    return "failed";
  }
  try {
    if ((await $.process.run(["open", url])).exitCode === 0) return "opened";
  } catch {
    // No `open` here (not macOS), or it hung; the toast below says where the page is.
  }
  $.ui.toast(`Open ${url} in your browser`);
  return "failed";
}

/**
 * Starts Agent Vox with no browser page when none answers. A ring startup prepares the inbox
 * without binding it. Returns null once the bridge answers, or the start script's refusal.
 */
async function startAgentVox($: EngineInterface, sessionId: string, ringOnly: boolean): Promise<string | null> {
  try {
    const result = await $.process.run(
      ["bash", `${$.plugin.root}/scripts/start-bridge.sh`, sessionId, await $.session.cwd(), ...(ringOnly ? ["--for-ring"] : [])],
      { env: { VOX_PORT: String(BRIDGE_PORT) }, timeoutMs: START_TIMEOUT_MS },
    );
    if (result.exitCode === 0) return null;
    const first = result.stderr.split("\n").find((line) => line.trim() !== "");
    return first === undefined ? `Agent Vox did not start; see ${SERVER_LOG}.` : first.replace(/^vox: /, "");
  } catch {
    return `Agent Vox did not start in time; see ${SERVER_LOG}.`;
  }
}

/**
 * The shared bridge preparation for direct user actions: contact it, or start it with the
 * existing no-open script, and reports this session's current inbox before the action runs.
 * The caller decides which capability to request; preparation never places a call or opens a page. Call may show its startup progress.
 */
async function prepareAgentVox(
  $: EngineInterface,
  link: BandLink,
  sessionId: string,
  onStarting?: () => Promise<void>,
  ringOnly = false,
): Promise<string | null> {
  if (link.reachable !== true) await poll($, link);
  if (link.reachable !== true) {
    if (onStarting !== undefined) await onStarting();
    const notStarted = await startAgentVox($, sessionId, ringOnly);
    // The start creates the socket's directories when they are missing, so an earlier refusal is out of date.
    link.http.socketVerdict = null;
    if (notStarted !== null) return notStarted;
    await poll($, link);
  }
  if ((await reportSession($, link)) === "failed") return "Can't verify this session's inbox. Check that the session is still running.";
  return null;
}

/** Program-origin invocations get the same non-replacing ring capability as the CLI and MCP. */
async function ringFromBand($: EngineInterface, link: BandLink): Promise<string> {
  const sessionId = await $.session.id();
  const notStarted = await prepareAgentVox($, link, sessionId, undefined, true);
  if (notStarted !== null) return `Can't ring: ${notStarted}`;
  const response = await fetchBridge($, link, `${BRIDGE_ORIGIN}/api/tools/ring`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  const answer: unknown = JSON.parse(response.text);
  return typeof answer === "object" && answer !== null && "message" in answer && typeof answer.message === "string"
    ? answer.message : "Can't ring: Agent Vox gave an invalid answer.";
}

/** The line a refused press shows: the bridge's reason, worded as why the band can't call. */
function cantCall(reason: string): string {
  return reason.startsWith("Can't call") ? reason : `Can't call: ${reason}`;
}

/**
 * The one Call path: a press of Call, Call here or the question's ✅ (with `replacing`, the
 * call the person agreed to hang up), and `/agentvox:vox`. Resolves one line saying what happened,
 * which `/agentvox:vox` prints; the band shows the same through its state.
 */
async function placeCall($: EngineInterface, link: BandLink, replacing?: string): Promise<string> {
  const { press } = link;
  if (press.calling !== null) return "A call is already being placed from this session.";
  press.question = null;
  press.callError = null;
  press.calling = "asking";
  await publish($, link);
  const fail = (reason: string): string => {
    press.callError = cantCall(reason);
    return press.callError;
  };
  try {
    const sessionId = await $.session.id();
    const notStarted = await prepareAgentVox($, link, sessionId, async () => {
      press.calling = "starting";
      await publish($, link);
    });
    if (notStarted !== null) return fail(notStarted);
    press.calling = "asking";
    if (link.held?.state.tcp !== "listening") return fail("Agent Vox's page port is in use or its listener is not available.");
    const answer = await ask($, link, placeCallCommand(crypto.randomUUID(), sessionId, replacing));
    if (answer === null) return fail("Agent Vox didn't answer. Try Call again.");
    if (answer.type === "rejected") return fail(answer.message);
    const result = parsePlaceCallResult(answer.result);
    if (result === null) return fail("Agent Vox gave an answer this band doesn't understand; update the agentvox plugin.");
    switch (result.outcome) {
      case "placing": {
        const page = await showPage($, link);
        return page === "failed"
          ? "Starting the call from this session. Open the companion page to connect."
          : "Starting the call from this session.";
      }
      case "here":
        await showPage($, link);
        return "The call is already on this session; the page is in front.";
      case "busy":
        press.question = {
          label: result.session.label,
          call: result.call,
          starting: result.starting,
          phone: result.media === "phone",
        };
        return `${questionText(press.question)} Answer on the band above the prompt.`;
    }
  } finally {
    press.calling = null;
    // Read what the press changed (a placement, a bind) at once rather than at the next tick.
    await poll($, link);
    await publish($, link);
  }
}

/**
 * Whether `s` was written by this version of the module. A reload keeps the session's state, so
 * for up to one tick the band can read a status an older version wrote; it draws nothing from that
 * rather than misread it, and the next poll writes a current one.
 */
function isCurrent(s: VoiceStatus): boolean {
  const written: Partial<Record<keyof VoiceStatus, unknown>> = s;
  return typeof written.call === "string" &&
    typeof written.helpOpen === "boolean" &&
    typeof written.hangUpPending === "boolean";
}

/**
 * The one-line question a `busy` answer puts to the person, always in words: it decides whether to
 * hang up a call, so it must be unmistakable, and it says so when that call is on the phone.
 */
function questionText(q: NonNullable<VoiceStatus["question"]>): string {
  const call = q.phone ? "phone call" : "call";
  return q.starting
    ? `A ${call} is starting in ${q.label}. Hang it up and call from here?`
    : `Hang up the ${call} in ${q.label} and call from here?`;
}

/**
 * `text` cut into runs with every occurrence of `name` marked bold, so a session's name stands out
 * in a sentence about it. One plain run when there is no name to mark.
 */
function emphasized(text: string, name: string | undefined): { text: string; bold: boolean }[] {
  if (name === undefined || name === "") return [{ text, bold: false }];
  return text
    .split(name)
    .flatMap((part, i) => (i === 0 ? [part] : [name, part]).map((t, j) => ({ text: t, bold: i > 0 && j === 0 })))
    .filter((run) => run.text !== "");
}

/**
 * The help for the hang-up question: why it is asked at all (one voice call at a time), what
 * switching costs, then what each answer does. Empty when no question is up.
 */
function questionHelp(q: VoiceStatus["question"]): string[] {
  if (q === null) return [];
  const call = `${q.starting ? "the call starting" : q.phone ? "the phone call" : "the call"} in ${q.label}`;
  return [
    `You may only have one voice call active at a time. Switching to this session will hang up ${call}.`,
    `${CONFIRM}  Switch to this session    ${CANCEL}  Keep ${call}`,
  ];
}

/**
 * Supporting text tone: emoji carry their own state colors independently of host text ink.
 * `faded` draws the whole mark, face and caption, dim: a state that belongs to another session.
 */
type Tone = "dim" | "faded" | "green" | "cyan";

/**
 * One semantic mark for call state or the separate phone row. `face` combines color emoji with a
 * braille spinner while something is under way; desktop also draws a short caption.
 * `words` retain the full explanation for help (which needs no pointer) and, where no caption
 * is drawn, for hover.
 */
interface Mark {
  readonly key: string;
  readonly face: string;
  /** Omitted for normal ink; attention emoji carry their own warning color. */
  readonly tone?: Tone;
  readonly words: string;
}

/** A control the band offers, drawn at the right in this order. */
type Control = "voice" | "mute" | "hang-up" | "call-here" | "begin";

/**
 * What the band draws for a status: its marks at the left, its controls at the right, and the
 * question, always drawn in full words because it decides whether to hang up a call.
 */
interface BandView {
  readonly marks: readonly Mark[];
  readonly controls: readonly Control[];
  /**
   * Controls drawn at the left, in place of a status: where nothing is wrong and nothing is under
   * way, the band states no state and offers the one thing to do.
   */
  readonly lead: readonly Control[];
  readonly question: string | null;
  /** What is wrong that the person can act on, one per line in red at the band's bottom. */
  readonly errors: readonly string[];
  /** An unconsumed phone link has its own row independently of the call phase or question. */
  readonly phoneLink: Mark | null;
}

/** Warning and uncertain states carry their own color in the emoji. */
const WARNING = "⚠️";
const UNKNOWN = "❓";
/** A call in another session: a bare phone, drawn faded with its words, distinct from the live call here. */
const ELSEWHERE_PHONE = "📞";
/** Permission and remote-device marks describe what needs attention alongside call state. */
const PERMISSION = "✋";
const REMOTE = "📱";
/** A request of this call's that waits in another session: a note, drawn dim, not a warning. */
const ELSEWHERE_REQUEST = "📨";
/** Always available: opens the words for everything on the band, without needing hover. */
const HELP = "ℹ️";

/**
 * How many extra terminal cells `text` is drawn with beyond the one each character is laid out
 * as. Emoji-block glyphs (the globe, microphone and receiver) draw two cells wide on terminals
 * while layout counts one, so a right-aligned group holding them starts that much too far right.
 * This is the existing compensation policy, shared by the terminal's emoji controls.
 */
function extraCells(text: string): number {
  return [...text].filter((c) => (c.codePointAt(0) ?? 0) >= 0x1f000).length;
}

/**
 * The blank cells kept at the band row's right end on the terminal, after the last control, so the
 * help button does not sit hard against Claude Code's `[-]` toggle. This is terminal-only
 * compensation; other hosts use the supplied body without terminal layout adjustments.
 */
const TERMINAL_RIGHT_PADDING = 3;

/**
 * The band row spans the supplied `bodyColumns`; the engine already reserves its toggle. Its right padding
 * absorbs the extra cells the wide glyphs in its right-aligned `labels` are drawn with, plus the
 * terminal's trailing blank cells. Padding remains inside that body. A backgrounded row keeps
 * its color across the padding, so the terminal live stripe fills it.
 * @see Claude Code 2.1.319 terminal AbovePrompt: bodyColumns is max(0, columns - 5).
 */
function bandRowSize(
  bodyColumns: number,
  labels: readonly string[],
  terminal: boolean,
): { width: number; paddingRight: number } {
  const trailing = terminal ? TERMINAL_RIGHT_PADDING : 0;
  return {
    width: Math.max(0, bodyColumns),
    paddingRight: terminal ? labels.reduce((n, l) => n + extraCells(l), trailing) : 0,
  };
}

/**
 * The blank cells kept to the left of each icon control in the band's right-hand group on the
 * terminal. The terminal draws those emoji two cells wide while layout counts one, so each icon
 * spills into the cell before it and, on the live green stripe, reads as smeared into its
 * neighbour. One cell of margin per control (on top of the gap between controls) keeps the glyph
 * clear; the controls' labels stay the bare glyphs. This compensation is confined to the terminal.
 */
const TERMINAL_ICON_MARGIN = 1;

/** What `control` does, in words, for the band's help. */
function controlWords(control: Control, s: VoiceStatus): string {
  const elsewhere = s.boundLabel ?? "another session";
  switch (control) {
    case "voice":
      return "Go to the voice conversation";
    case "mute":
      return s.muted ? "Unmute your microphone" : "Mute your microphone";
    case "hang-up":
      return s.boundHere ? "Hang up the call" : `Hang up the call in ${elsewhere}`;
    case "call-here":
      return `Switch the call to this session (asks before hanging up the call in ${elsewhere})`;
    case "begin":
      return "Begin a voice call from this session";
  }
}

/** The face of `control`, as the band draws it, for the help's lines. */
function controlFace(control: Control, s: VoiceStatus): string {
  switch (control) {
    case "voice":
      return GO_TO_VOICE;
    case "mute":
      return s.muted ? MIC_OFF : MIC_ON;
    case "hang-up":
      return HANG_UP;
    case "call-here":
    case "begin":
      return CALL;
  }
}

/**
 * Short desktop captions use the existing hover/help vocabulary. Details remain in those full
 * explanations, so a long failure reason or tool name does not become the default status label.
 */
function desktopCaption(mark: Mark, s: VoiceStatus): string {
  switch (mark.key) {
    case "health":
      return s.health?.known === false ? "Can't tell yet" : mark.words;
    case "permission":
      return "Waiting for your permission";
    case "remote":
      return s.remoteLink === "joined" ? "The call is on your phone" : "Waiting for the phone";
    default:
      return mark.words;
  }
}

/**
 * The band's help: one line per visible control, its glyph and what pressing it actually does,
 * then the help button itself. Errors need no line: their rows already say it in full. Where the
 * row already says a mark in words (the desktop's state/phone row, or a caption with the full
 * explanation), the help does not say it again.
 */
function helpLines(view: BandView, s: VoiceStatus, desktop: boolean): string[] {
  const unsaid = [...view.marks, ...(!desktop && view.phoneLink !== null ? [view.phoneLink] : [])].filter(
    (mark) => !(desktop && (mark.key === "state" || desktopCaption(mark, s) === mark.words)),
  );
  return [
    ...unsaid.map((mark) => {
      // The spinner says something is under way; the words say what, so help shows only them.
      const face = [...mark.face].filter((c) => !(SPINNER_FRAMES as readonly string[]).includes(c)).join("");
      return face === "" ? mark.words : `${face}  ${mark.words}`;
    }),
    ...view.lead.map((control) => `${controlFace(control, s)}  ${controlWords(control, s)}`),
    ...view.controls.map((control) => `${controlFace(control, s)}  ${controlWords(control, s)}`),
    ...(view.phoneLink === null ? [] : [CANCEL_LINK_HELP]),
    `${HELP}  Hide this help`,
  ];
}

/**
 * The band's marks and controls for `s`, seen from this session, and the errors under them. Errors
 * are separate from where the call is: they never replace the state row, which still says where
 * the call is and offers what can be done.
 */
function bandView(s: VoiceStatus): BandView {
  return {
    ...stateView(s),
    errors: bandErrors(s),
    // A live mailbox key outlasts call setup, lapse and session switches. Its presentation is
    // composed separately so no call-state branch can silently hide the unconsumed link.
    phoneLink: s.reachable && s.remoteLink === "pending"
      ? {
          key: "remote",
          face: `${REMOTE}${BUSY}`,
          tone: "dim",
          words: "A remote link is ready, waiting for the phone",
        }
      : null,
  };
}

/**
 * Everything wrong that the person can act on, each its own line: the last Call press's own
 * failure, a dropped call, a placed call no page started, and settings any call needs. Each lasts
 * until the next call action clears it or its cause goes away. None shows while a Call press or
 * its question is under way, which supersede them.
 */
function bandErrors(s: VoiceStatus): string[] {
  if (s.calling !== null || s.question !== null) return [];
  const errors: string[] = [];
  if (s.callError !== null) errors.push(s.callError);
  if (s.dropped !== undefined) {
    const detail = s.dropped === "connection-lost" ? "the connection was lost" : s.dropped === "expired" ? "the voice session expired" : "the call ended unexpectedly";
    errors.push(`Your call dropped: ${detail}. Press Call to start again.`);
  }
  if (s.reachable && s.call === "lapsed") errors.push("The ring expired. Press Call to start a new call.");
  // A setting is not call state: it is reported whenever the bridge lacks it. The bridge reads
  // .env again when Call is pressed, so adding the setting is enough.
  if (s.voiceMissing.length > 0) errors.push(missingLine(s.voiceMissing));
  return errors.filter((e, i) => errors.indexOf(e) === i);
}

/** Where the call is, seen from this session, and the controls that apply there. */
function stateView(s: VoiceStatus): Omit<BandView, "errors" | "phoneLink"> {
  const view = (marks: Mark[], controls: Control[] = []): Omit<BandView, "errors" | "phoneLink"> => ({
    marks,
    controls,
    lead: [],
    question: null,
  });
  const state = (face: string, tone: Tone, words: string): Mark => ({
    key: "state",
    face,
    tone,
    words,
  });

  if (s.calling === "starting") return view([state(BUSY, "dim", "Starting Agent Vox…")]);
  if (s.calling === "asking") return view([state(BUSY, "dim", "Calling…")]);
  if (s.question !== null) return { ...view([]), question: questionText(s.question) };
  if (s.call === "reconnecting") {
    const limit = s.rejoinLimitedUntil === undefined ? "" : ` until ${new Date(s.rejoinLimitedUntil).toLocaleTimeString()}. Signing credentials shorten the window. Use long-lived credentials such as an IAM user key or Cloudflare R2.`;
    return { ...view([state(BUSY, "dim", `Phone reconnecting${limit}`)], ["hang-up"]), lead: [s.boundHere ? "begin" : "call-here"] };
  }
  const elsewhere = s.boundLabel ?? "another session";
  if (!s.boundHere && s.call === "live") {
    return {
      ...view([state(ELSEWHERE_PHONE, "faded", `On a call in ${elsewhere}`)], ["mute", "hang-up"]),
      lead: ["call-here"],
    };
  }
  if (!s.boundHere && (s.call === "connecting" || s.call === "placing")) {
    return {
      ...view([state(`${ELSEWHERE_PHONE}${BUSY}`, "faded", `A call is starting in ${elsewhere}`)], ["hang-up"]),
      lead: ["call-here"],
    };
  }
  if (!s.reachable || !s.boundHere || s.call === "none") {
    // Ready is assumed: the band shows no state, only the way to begin a call. With no bridge
    // running it is the same band, since Call starts the bridge itself; whether one is up is not
    // something the person acts on.
    return { ...view([]), lead: ["begin"] };
  }
  if (s.call === "lapsed") {
    // The red row below says the call didn't start; the band offers only to begin again.
    return { ...view([]), lead: ["begin"] };
  }
  if (s.call === "placing")
    return view(
      [state(BUSY, "dim", "Waiting for the companion page…")],
      ["voice", "hang-up"],
    );
  if (s.call === "connecting")
    return view([state(BUSY, "dim", "Connecting…")], ["voice", "hang-up"]);

  // A call up here: the green phone, and a mark only for what needs one.
  const marks: Mark[] = [
    state(PHONE, "green", s.muted ? "On a call here, muted" : "On a call here"),
  ];
  if (s.pendingTool !== null) {
    marks.push({
      key: "permission",
      face: PERMISSION,
      words: `Waiting for your permission: ${s.pendingTool}`,
    });
  }
  if (s.health !== null) {
    marks.push(
      s.health.known
        ? { key: "health", face: WARNING, words: s.health.text }
        : { key: "health", face: UNKNOWN, tone: "cyan", words: s.health.text },
    );
  }
  if (s.requestElsewhere !== null) {
    marks.push({ key: "elsewhere", face: ELSEWHERE_REQUEST, tone: "dim", words: s.requestElsewhere });
  }
  // A phone opening a link that waits during this call takes the call over; say so.
  if (s.remoteLink === "joined")
    marks.push({ key: "remote", face: REMOTE, tone: "dim", words: "The call is on your phone" });
  return view(marks, ["voice", "mute", "hang-up"]);
}

/**
 * `missing` voice settings (kept in `~/.agentvox/.env` or the shell), as the line that says the band can't call and what to do. Pressing Call
 * again is enough once they are added: the bridge reads .env again when a call finds one missing.
 */
function missingLine(missing: readonly string[]): string {
  const many = missing.length > 1;
  return `Can't call: ${missing.join(" and ")} ${many ? "aren't" : "isn't"} set in ~/.agentvox/.env or your shell. Add ${many ? "them" : "it"}, then press Call again.`;
}

/**
 * The envelope the bridge posts for a spoken request (see packages/server claude/envelope.ts).
 *
 * It is matched at the start of any line, not only of the row: the bridge's message may reach
 * the working session relayed by another session, which wraps it in a preamble ("Another
 * Claude session sent a message:") and the app's own peer-message trailer. Only the speaker
 * and the quoted words are kept; the request id, the instruction line and anything after
 * the transcript are noise in the chat.
 *
 * The speaker is the call's user name, which may itself contain a colon, so it runs to the last
 * colon before the line break. A call without a name says "the user" (see {@link speakerLabel}).
 */
const DELEGATION_RE =
  /^\[agentvox · request [^\]]+\] Spoken request from (?<who>[^\n]+?):\s*\n"(?<said>[\s\S]*?)"(?:\n|$)/m;

/** What the bridge's envelope calls a user it has no name for. */
const UNNAMED_SPEAKER = "the user";

/**
 * A spoken request that carries the voice agent's follow-up questions: after the same first line,
 * the exchange in order, one labelled, quoted line per speaker turn (`Voice agent: "…"`,
 * `Ada: "…"`), up to the line that is not one.
 */
const EXCHANGE_RE =
  /^\[agentvox · request [^\]]+\] Spoken request from (?<who>[^\n]+?):\s*\n(?<lines>(?:[^\n]+?: "[^\n]*"(?:\n|$))+)/m;

/** The envelope's label on the voice agent's own lines. */
const VOICE_LINE_LABEL = "Voice agent";

/**
 * The label the envelope puts on the user's lines: their name, or "The user" when the call carries
 * none or the name reads as the voice agent's label.
 */
function userLineLabel(who: string): string {
  return who === UNNAMED_SPEAKER || who.toLowerCase() === VOICE_LINE_LABEL.toLowerCase() ? "The user" : who;
}

/**
 * What the user said in a spoken request: the quoted line, or the user's labelled lines of an
 * exchange joined, never the voice agent's. Null when the text carries neither form.
 */
function spokenRequest(text: string): { who: string; said: string } | null {
  const plain = DELEGATION_RE.exec(text)?.groups;
  if (plain !== undefined) return { who: plain["who"] ?? UNNAMED_SPEAKER, said: plain["said"] ?? "" };
  const exchange = EXCHANGE_RE.exec(text)?.groups;
  if (exchange === undefined) return null;
  const who = exchange["who"] ?? UNNAMED_SPEAKER;
  const lead = `${userLineLabel(who)}: "`;
  const said = (exchange["lines"] ?? "")
    .split("\n")
    .filter((line) => line.startsWith(lead) && line.endsWith('"'))
    .map((line) => line.slice(lead.length, -1))
    .join(" ");
  return { who, said };
}

/**
 * Who the spoken line says spoke: the call's user by name, or "You" when the call carried no
 * name, since the person reading the terminal is the person on the call.
 */
function speakerLabel(who: string | undefined): string {
  return who === undefined || who === UNNAMED_SPEAKER ? "You" : who;
}
/** Any other envelope of the bridge's (a resume, a future kind): the tag alone identifies it. */
const ENVELOPE_RE = /^\[agentvox · (?<kind>[^\]\s]+)[^\]]*\]/m;

export const register: Register = (on) => {
  // A refused registration must not let this plugin intercept another owner's /vox command.
  let ownsGlobalCommand = false;
  const link: BandLink = {
    contextRows: new Map(),
    contextGeneration: 0,
    contextCompactions: 0,
    receipt: null,
    held: null,
    seen: 0,
    reachable: null,
    pending: new Map(),
    press: { calling: null, question: null, callError: null, helpOpen: false },
    lastPollAt: null,
    pollsStarted: 0,
    polling: false,
    http: createBridgeHttp(),
    spinner: null,
    reported: null,
    reporting: false,
    reportQueue: Promise.resolve(),
    reportPrune: Promise.resolve(),
    token: { seen: null, generation: null, owed: null, asking: false, appendedRow: null },
  };
  // A spoken request shows as what was said, not as the envelope that carried it, however the
  // envelope reached this session (posted directly, or relayed by another session). The full
  // text stays in the transcript (ctrl+o), so nothing is lost.
  //
  // A row another session sent (`from` set) is drawn compact even when it reports expanded: the
  // desktop's "Message from another session" label reports any body that fits its cap as
  // expanded, so there the flag does not mean ctrl+o. Only a row typed or posted directly keeps
  // its full text in the expanded view.
  //
  // A reply token in any row (the call-start row, an envelope's token line) is drawn masked, in the
  // compact and the expanded view alike; the model still reads the row as stored.
  on("ui.render", { component: "UserMessage" }, ($, raw, next) => {
    const text = maskReplyTokens(raw.props.text);
    const e = text === raw.props.text ? raw : { ...raw, props: { ...raw.props, text } };
    if (e.props.isExpanded && e.props.from === undefined) return next(e);
    const spoken = spokenRequest(e.props.text);
    const { Box, Text } = $.ui.resolve(e);
    if (spoken !== null) {
      const said = spoken.said;
      const who = speakerLabel(spoken.who);
      return (
        <Box>
          <Text color="magenta">🎙 {who} said: </Text>
          <Text>{said}</Text>
        </Box>
      );
    }
    const other = ENVELOPE_RE.exec(e.props.text);
    // The call-start row is hidden: the engine decides whether it is drawn at all, masked.
    if (other?.groups?.["kind"] === "call") return next(e);
    if (other?.groups !== undefined) {
      return (
        <Box>
          <Text color="magenta" dimColor>
            🎙 voice {other.groups["kind"] ?? "message"}
          </Text>
        </Box>
      );
    }
    return next(e);
  });

  // A tool row that carries a reply token (`say`'s `replyToken`, `vox say --reply-token` in a
  // Bash command) draws it masked; the call itself, and what the model reads, keep it.
  on("ui.render", { component: "ToolUse" }, (_$, e, next) => {
    const input = maskReplyTokensIn(e.props.input);
    const output = maskReplyTokensIn(e.props.output);
    if (input === e.props.input && output === e.props.output) return next(e);
    return next({ ...e, props: { ...e.props, input, ...(output === undefined ? {} : { output }) } });
  });

  // Claude's own reply text can narrate the token ("I'll pass vrt_… with the say") although the
  // etiquette forbids it; it is drawn masked, and the model's stored reply keeps what it wrote.
  on("ui.render", { component: "AssistantMessage" }, (_$, e, next) => {
    const text = maskReplyTokens(e.props.text);
    if (text === e.props.text) return next(e);
    return next({ ...e, props: { ...e.props, text } });
  });

  // A folded run of calls draws one line, which can show the calls' own input and output, and a
  // rewrite of the calls does not change that line. So a group holding a token is masked and also
  // unfolded: each call then draws as its own tool row, which the hook above masks.
  on("ui.render", { component: "ToolGroup" }, (_$, e, next) => {
    const calls = e.props.calls.map((call) => {
      const input = maskReplyTokensIn(call.input);
      const output = maskReplyTokensIn(call.output);
      if (input === call.input && output === call.output) return call;
      return { ...call, input, ...(output === undefined ? {} : { output }) };
    });
    if (calls.every((call, i) => call === e.props.calls[i])) return next(e);
    return next({ ...e, props: { ...e.props, calls, isExpanded: true } });
  });

  // A standalone tool row's result is its own block, and it is the text the model read: a failed
  // `vox say` whose error echoes its command carries the token there. It is drawn masked too,
  // keeping the result's shape so the tool's own renderer still reads it; the stored result keeps it.
  on("ui.render", { component: "ToolResult" }, (_$, e, next) => {
    const output = maskReplyTokensIn(e.props.output);
    if (output === e.props.output) return next(e);
    return next({ ...e, props: { ...e.props, output } });
  });

  // A main-conversation compaction can drop the call-start row and invalidate context receipts.
  // An attempted compaction also invalidates receipts while its outcome is uncertain, even if skipped.
  on("session.compact", async (_$, e, next) => {
    const main = e.agentId === undefined && e.trigger !== "precompute";
    if (main) {
      link.contextCompactions += 1;
      invalidateContext(link);
    }
    try {
      const result = await next(e);
      if (main && result.skip === undefined && link.token.seen !== null) {
        link.token.owed = { kind: "again" };
      }
      return result;
    } finally {
      if (main) {
        link.contextCompactions -= 1;
        invalidateContext(link);
      }
    }
  });

  // A clear keeps the process but ends the old conversation. Its successor reports immediately.
  on("session.end", async ($, e, next) => {
    if (e.reason === "clear" || e.reason === "resume") {
      try {
        const { socketPath, sequence } = await nextReportSequence($, link);
        if (socketPath && sequence !== undefined) {
          await fetchBridge($, link, SESSION_RETIREMENT_URL, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: e.sessionId, socketPath, sequence }),
          });
        }
      } catch { /* The next report also identifies the replacement. */ }
    }
    return next(e);
  });
  on("classic.SessionStart", async ($, e, next) => {
    if ((e.source === "clear" || e.source === "resume") && e.agent_type === undefined) await reportSession($, link);
    return next(e);
  });

  on("session.start", async ($, e, next) => {
    link.reportPrune = pruneReportCounters($);
    try {
      await $.command.register({ name: GLOBAL_VOICE_COMMAND, description: "Start an Agent Vox call from this session" });
      ownsGlobalCommand = true;
    } catch {
      // A name collision or unsupported registration leaves the qualified command and band usable.
      ownsGlobalCommand = false;
    }

    // Submits a claimed request as the user's turn and tells the bridge whether it entered. A
    // request claimed mid-turn waits here for that turn to end, so the claim loop does not wait
    // on it: polling must go on, or the bridge stops handing requests to this session.
    const submit = async (sessionId: string, request: SpokenRequest): Promise<void> => {
      let dropped: string | null;
      try {
        let text = request.text;
        if (request.context !== undefined) {
          let reason: ContextFallbackReason | null = "unavailable";
          const generation = link.contextGeneration;
          try {
            const surfaces = await $.session.surfaces();
            if ((await $.session.id()) !== sessionId) reason = "session";
            else if (surfaces.length === 0 || surfaces.some((surface) => surface !== "terminal")) reason = "surface";
            else if (link.contextCompactions > 0 || generation !== link.contextGeneration || !request.context.rows.every((row) => link.contextRows.get(row.id) === row.text)) reason = "receipt";
            else reason = null;
          } catch {
            // A host that cannot verify the rows needs the complete request.
          }
          if (reason !== null) {
            text = request.context.fallback;
            try {
              await fetchBridge($, link, CONTEXT_FALLBACK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, requestId: request.id, reason }) });
            } catch {
              // The full request remains usable even if the report could not be sent.
            }
          }
        }
        // Context verification can await the host; check the conversation again immediately
        // before submitting so a clear cannot send this request into its successor.
        if ((await $.session.id()) !== sessionId) dropped = "session-changed";
        else {
          const result = await $.prompt.submit({ text, asUser: true });
          dropped = result.drop ?? null;
        }
      } catch (err) {
        dropped = err instanceof Error ? err.message : String(err);
      }
      const report =
        dropped === null
          ? { url: REQUEST_DELIVERED_URL, body: { sessionId, requestId: request.id } }
          : {
              url: REQUEST_DROPPED_URL,
              body: { sessionId, requestId: request.id, reason: dropped.slice(0, DROP_REASON_MAX) },
            };
      try {
        await fetchBridge($, link, report.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(report.body),
        });
      } catch {
        // The bridge went away; with no call left there is nobody to tell.
      }
    };

    // Asks for the next spoken request while the bridge is bound here. One claim at a time,
    // so a slow answer cannot stack requests. The id is read on every claim, not once here: a
    // resume or /clear carries the session on under a new id without another session.start.
    let claiming = false;
    let claimingContext = false;
    const claimContext = async (): Promise<void> => {
      if (claimingContext) return;
      const s = await read($, status);
      if (s === null || !s.reachable || !s.boundHere) return;
      claimingContext = true;
      try {
        const sessionId = await $.session.id();
        const surfaces = await $.session.surfaces();
        const compatible = surfaces.length > 0 && surfaces.every((surface) => surface === "terminal");
        const held = link.held;
        if (held?.state.session?.id !== sessionId) return;
        const bindingGeneration = held.state.session.bindingGeneration;
        const generation = link.contextGeneration;
        const res = await fetchBridge($, link, CONTEXT_CLAIM_URL, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId, compatible }),
        });
        const row = res.ok ? parseContextClaim(res.text) : null;
        if (row === null) return;
        let stored = false;
        if (compatible && generation === link.contextGeneration && link.contextCompactions === 0) {
          try {
            // A rebind can precede the next band poll. Read the current binding without
            // acknowledging command answers or collecting spoken-reply notices.
            const fresh = await fetchBridge($, link, snapshotUrl(BAND_SURFACE, null));
            const snapshot = fresh.ok ? parseSnapshot(fresh.text) : null;
            const bound = snapshot?.state?.session;
            if (snapshot?.run === held.run && bound?.id === sessionId && bound.bindingGeneration === bindingGeneration) {
              const current = await $.session.surfaces();
              if (
                current.length > 0 && current.every((surface) => surface === "terminal") &&
                (await $.session.id()) === sessionId && generation === link.contextGeneration &&
                link.contextCompactions === 0
              ) {
                stored = storedContext(await $.session.append({ message: { type: "user", content: [{ type: "text", text: row.text }] } }), row.text);
                if (stored && (await $.session.id()) === sessionId && generation === link.contextGeneration && link.contextCompactions === 0) rememberContextRow(link.contextRows, row.id, row.text);
                else stored = false;
              }
            }
          } catch {
            // An unverifiable binding or append leaves the request's fallback in charge.
            stored = false;
          }
        }
        await fetchBridge($, link, CONTEXT_RECEIPT_URL, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId, id: row.id, stored }),
        });
      } catch {
        // A missing host capability or unreachable bridge leaves the request's fallback in charge.
      } finally {
        claimingContext = false;
      }
    };
    const claim = async (): Promise<void> => {
      if (claiming) return;
    const s = await read($, status);
      if (s === null || !s.reachable || !s.boundHere) return;
      claiming = true;
      try {
        const sessionId = await $.session.id();
        const res = await fetchBridge($, link, REQUEST_CLAIM_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId }),
        });
        const request = res.ok ? parseClaim(res.text) : null;
        if (request !== null) void submit(sessionId, request);
      } catch {
        // The bridge is down or restarting; the poll notices and stops the claims.
      } finally {
        claiming = false;
      }
    };

    void poll($, link);
    $.clock.every(TICK_MS, () => {
      void tick($, link).then(async () => {
        const id = await $.session.id();
        const run = link.held?.run;
        if (run !== undefined && !link.reporting && (link.reported?.sessionId !== id || link.reported.run !== run)) {
          link.reporting = true;
          try { await reportSession($, link); } finally { link.reporting = false; }
        }
      }).catch(() => { /* The next tick can try reporting again. */ });
      void claim();
      void claimContext();
      void handOverToken($, link);
    });
    return next(e);
  });

  // `/agentvox:vox` is the Call press typed: the same path, answered here so no model turn is spent.
  on("command.run", { command: VOICE_COMMAND }, async ($, event) => {
    try {
      if (!isDirectUserCommand(event.origin)) return { text: await ringFromBand($, link) };
      return { text: await placeCall($, link) };
    } catch (err) {
      // Never let a failure fall through to the command file, which would spend a model turn.
      return { text: cantCall(err instanceof Error ? err.message : String(err)) };
    }
  }).catch(() => ({
    text: "Can't call: the band hit an error. Try Call on the band above the prompt.",
  }));

  // A model tool cannot use the human invitation paths; direct commands use process primitives.
  on("tool.call", { tool: "Bash" }, (_$, e, next) =>
    isPickupBashCommand(e.command) ? { deny: PICKUP_TOOL_REFUSAL }
      : isMintBashCommand(e.command) ? { deny: MINT_TOOL_REFUSAL } : next(e));

  on("command.run", { command: LINK_COMMAND }, async ($, e) => ({
    text: await makePhoneLink($, link, e.origin),
  })).catch(() => ({ text: "Can't make a phone link: the band hit an error. Reload the plugin and try again." }));
  // The global name is ours only after registration succeeds; otherwise let its owner answer.
  on("command.run", { command: GLOBAL_VOICE_COMMAND }, async ($, e, next) => {
    if (!ownsGlobalCommand) return next(e);
    try {
      if (!isDirectUserCommand(e.origin)) return { text: await ringFromBand($, link) };
      return { text: await placeCall($, link) };
    } catch (err) {
      return { text: cantCall(err instanceof Error ? err.message : String(err)) };
    }
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    if (e.props.hasSurvey || s === null || !isCurrent(s)) {
      // Passing through to host chrome hides every animated row. Its interval must not keep
      // writing frames in the background; a later visible render starts a fresh period.
      link.spinner?.cancel();
      link.spinner = null;
      return next(e);
    }
    const idleOffline = !s.reachable && s.calling === null && s.callError === null;
    if (idleOffline && !BAND_ALWAYS_SHOWN) {
      link.spinner?.cancel();
      link.spinner = null;
      return next(e);
    }

    const { Box, Text, Button } = $.ui.resolve(e);
    const call = (): void => {
      void placeCall($, link);
    };
    const goToVoice = (): void => {
      void showPage($, link);
    };
    // The press asks for the other of what the band shows, or of what a press still pending asked.
    const toggleMute = (): void => {
      const asked = [...link.pending.values()]
        .map((p) => p.command)
        .filter((c) => c.name === "call.setMuted")
        .at(-1);
      const current = asked?.name === "call.setMuted" ? asked.args.muted : s.muted;
      void send($, link, setMutedCommand(crypto.randomUUID(), !current));
    };
    const hangUp = (): void => {
      void send($, link, hangUpCommand(crypto.randomUUID()));
    };
    const question = s.question;
    const yes = (): void => {
      if (question !== null) void placeCall($, link, question.call);
    };
    const no = (): void => {
      link.press.question = null;
      void publish($, link);
    };
    const toggleHelp = (): void => {
      link.press.helpOpen = !link.press.helpOpen;
      void publish($, link);
    };

    const terminal = e.surface === "terminal";
    const desktop = e.surface === "desktop";
    // Something under way turns the spinner; the clock stops as soon as nothing is.
    const settled = bandView(s);
    const turning = settled.phoneLink !== null || settled.marks.some((m) => m.face.includes(BUSY));
    if (turning && link.spinner === null) {
      link.spinner = $.clock.every(SPINNER_MS, () => {
        void update($, spinnerStep, (step) => step + 1);
      });
    } else if (!turning && link.spinner !== null) {
      link.spinner.cancel();
      link.spinner = null;
    }
    const frame = turning ? spinnerFrame(await read($, spinnerStep)) : BUSY;
    const view: BandView = {
      ...settled,
      marks: settled.marks.map((m) => ({ ...m, face: m.face.replace(BUSY, frame) })),
      phoneLink: settled.phoneLink === null
        ? null
        : { ...settled.phoneLink, face: settled.phoneLink.face.replace(BUSY, frame) },
    };
    const muteLabel = s.muted ? MIC_OFF : MIC_ON;
    const labels: Record<Control, string> = {
      voice: GO_TO_VOICE,
      mute: muteLabel,
      "hang-up": HANG_UP,
      "call-here": desktop ? "Switch to this session" : CALL,
      begin: `${CALL} Begin voice call`,
    };
    // Controls are borderless, so the band blends into the background; a toggle is bordered while on.
    // The desktop app ignores color and styled children inside a Button, so each carries only its
    // label. Mute is on while the microphone is muted; while the bridge has yet to confirm a press it
    // is drawn dim and keeps showing the confirmed state until then. Hang up uses the same
    // acknowledgement/revision boundary for its pending cue without predicting that the call ended.
    const controls: Record<Control, ReturnType<typeof Button>> = {
      voice: <Button key="voice" label={labels.voice} plain onPress={goToVoice} />,
      mute: (
        <ToggleButton
          Button={Button}
          on={s.muted}
          dimColor={s.mutePending}
          key="mute"
          label={labels.mute}
          onPress={toggleMute}
        />
      ),
      "hang-up": (
        <Button
          key="hang-up"
          label={labels["hang-up"]}
          plain
          {...(s.hangUpPending ? { dimColor: true } : {})}
          onPress={hangUp}
        />
      ),
      "call-here": <Button key="call" label={labels["call-here"]} plain onPress={call} />,
      begin: <Button key="call" label={labels.begin} plain onPress={call} />,
    };
    // Only a confirmed call live here gets the terminal stripe or bold green desktop words.
    const liveHere =
      view.question === null &&
      view.marks.some((m) => m.key === "state" && m.face === PHONE && m.tone === "green");
    const rowFor = (labels: readonly string[]) => bandRowSize(e.props.bodyColumns, labels, terminal);
    const striped = terminal && liveHere;
    const stripe = striped ? { backgroundColor: LIVE_STRIPE_BACKGROUND } : {};
    const ink = striped ? { color: LIVE_STRIPE_INK } : {};
    // Help is a toggle: bordered while open, borderless while closed.
    const helpButton = (
      <ToggleButton Button={Button} on={s.helpOpen} key="help" label={HELP} onPress={toggleHelp} />
    );
    // Below the band's main rows: the help when it is open (what everything on the band means, in
    // words, one line each, so it works without a pointer), then any errors in red at the very
    // bottom. Where the band has too few rows left, the help lines join into one.
    // A band that only offers to begin a call explains itself, so it offers no help.
    const helpOffered = view.phoneLink !== null ||
      !(view.marks.length === 0 && view.lead.length > 0 && view.controls.length === 0);
    const errorRows = view.errors.map((error, i) => (
      <Box key={`error-${String(i)}`} {...rowFor([])}>
        <Text color="red">{error}</Text>
      </Box>
    ));
    // Capture the displayed ID rather than read a newer link when a stale press arrives.
    const pendingLinkId = link.held?.state.remoteLink?.id;
    const cancelLink = (): void => {
      if (pendingLinkId !== undefined) {
        void send($, link, cancelLinkCommand(crypto.randomUUID(), pendingLinkId));
      }
    };
    const cancelLabel = terminal ? CANCEL_LINK : "Cancel link";
    const cancellingLink = [...link.pending.values()].some(
      ({ command }) => command.name === "remoteLink.cancel" && command.args.id === pendingLinkId,
    );
    const phoneRow = view.phoneLink === null ? null : (
      <Box key="open-link" gap={1} {...rowFor([cancelLabel])}>
        <Button
          key="cancel-link"
          label={cancelLabel}
          plain
          {...(cancellingLink ? { dimColor: true } : {})}
          onPress={cancelLink}
        />
        <Text dimColor>{view.phoneLink.face}</Text>
        <Text> Phone link ready · opening it takes the call</Text>
      </Box>
    );
    const withHelp = (primary: readonly ReturnType<typeof Box>[]): ReturnType<typeof Box> => {
      const main = phoneRow === null ? primary : [...primary, phoneRow];
      if (!s.helpOpen || !helpOffered) {
        const rows = [...main, ...errorRows];
        return rows.length === 1 && rows[0] !== undefined ? rows[0] : <Box flexDirection="column">{rows}</Box>;
      }
      const lines =
        view.question === null
          ? helpLines(view, s, desktop)
          : [
              ...questionHelp(s.question),
              ...(view.phoneLink === null ? [] : [CANCEL_LINK_HELP]),
              `${HELP}  Hide this help`,
            ];
      const fits = main.length + lines.length + errorRows.length <= e.props.maxRows;
      const shown = fits ? lines : [lines.join(" · ")];
      return (
        <Box flexDirection="column">
          {main}
          {shown.map((line, i) => (
            <Box key={`help-${String(i)}`} {...rowFor([])}>
              <Text dimColor>{line}</Text>
            </Box>
          ))}
          {errorRows}
        </Box>
      );
    };
    if (view.question !== null) {
      return withHelp([
        <Box key="question" justifyContent="space-between" {...rowFor([HELP])}>
          <Text>
            {`${WARNING} `}
            {emphasized(view.question, s.question?.label).map((run, i) =>
              run.bold ? (
                <Text key={`run-${String(i)}`} bold>
                  {run.text}
                </Text>
              ) : (
                run.text
              ),
            )}
          </Text>
          <Box gap={1}>
            <ConfirmationButtons Box={Box} Button={Button} key="answer" onConfirm={yes} onCancel={no} />
            {helpButton}
          </Box>
        </Box>,
      ]);
    }
    // Desktop words the state immediately; terminal keeps its captions and hover explanations.
    // A live call here reads as bold green words, which carry the live state on their own, with Hang
    // up just before them: the control that ends the call sits next to the words that say it is up.
    // An unconsumed phone link is a live key to this call, so its own row and control compose with
    // every call phase rather than being a mark owned by the status row.
    // Hang up leads the row from the moment a call here is under way, before the spinner and the
    // words, so it holds still while the spinner comes and goes and the words change length from
    // "Starting the call…" through "Connecting…" to "On a call".
    const hangUpBesideState = desktop && s.boundHere && view.question === null && view.controls.includes("hang-up");
    const rowControls = hangUpBesideState
      ? view.controls.filter((c) => c !== "hang-up")
      : view.controls;
    const marks = view.marks.map((mark) => (
      <Box key={mark.key}>
        {hangUpBesideState && mark.key === "state" ? (
          <Box marginRight={1}>{controls["hang-up"]}</Box>
        ) : null}
        {desktop && liveHere && mark.key === "state" ? (
          <Text color={LIVE_STRIPE_BACKGROUND} bold>
            {s.muted ? "On a call · muted" : "On a call"}
          </Text>
        ) : null}
        {!(desktop && liveHere && mark.key === "state") ? (
          <Text
            {...(striped
              ? ink
              : mark.tone === "dim" || mark.tone === "faded"
                ? { dimColor: true }
                : mark.tone === undefined ? {} : { color: mark.tone })}
          >
            {mark.face}
          </Text>
        ) : null}
        {desktop && !(liveHere && mark.key === "state") ? (
          <Text {...(mark.tone === "faded" ? { dimColor: true } : {})}> {desktopCaption(mark, s)}</Text>
        ) : null}
        {terminal && mark.key === "state" && mark.face === PHONE && mark.tone === "green" ? (
          <Text {...ink}> {VOICE_ACTIVE_CAPTION}</Text>
        ) : null}
        {!desktop ? (
          <Box display="none" hover={{ display: "flex" }}>
            <Text {...(striped ? ink : { dimColor: true })}> {mark.words}</Text>
          </Box>
        ) : null}
      </Box>
    ));
    const statusRow = (
      <Box
        key="status"
        justifyContent="space-between"
        {...rowFor([...view.controls.map((c) => labels[c]), HELP])}
        {...stripe}
      >
        <Box gap={1}>
          {marks}
          {view.lead.map((control) => (
            <Box key={`lead-${control}`}>{controls[control]}</Box>
          ))}
        </Box>
        <Box gap={1}>
          {[
            ...rowControls.map((control) => [control, controls[control]] as const),
            ...(helpOffered ? [["help", helpButton] as const] : []),
          ].map(([key, button]) => (
            <Box key={`slot-${key}`} marginLeft={terminal ? TERMINAL_ICON_MARGIN : 0}>
              {button}
            </Box>
          ))}
        </Box>
      </Box>
    );
    return withHelp([statusRow]);
  });
};
