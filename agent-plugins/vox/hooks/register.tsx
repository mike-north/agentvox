/**
 * Agent Vox status band: a one-line bar above the prompt that appears when the voice
 * command runs and stays while the call is live on this session. It opens the companion page
 * on request, shows what the call is doing (connecting; a green phone while the call is up; a
 * turning wheel while Claude works on a request; words for a permission wait, mute or the
 * remote link) and hangs the call up from the terminal. Its controls are glyphs (a globe, the
 * microphone, a red phone) whose labels name them. It also shows while a disposable remote link
 * waits for a phone; that link cannot be cancelled from here, so with no call up and nothing
 * connecting the band offers no hang-up button. While the bridge runs with no call here, the band
 * is one dim line saying so; bound to another session or to none, it says which and offers Bind
 * here. Only when the bridge is down does the band draw nothing.
 *
 * The band is a `control` surface of the bridge's surface contract, on the polling transport
 * (see ./surface.ts). It has one surface id, made when the module loads, so `/clear` and resume,
 * which change the session id under a running band, do not change who the bridge thinks it is.
 * One one-second tick drives it: the band polls `/api/surface/snapshot` every second while the
 * bridge is bound to this session or a command of its own waits for an answer, and every five
 * seconds otherwise, so a band in any other session stays cheap and quiet (no toasts, no errors
 * while no bridge runs). Every network call fails fast when no bridge listens, and at most one poll
 * is in flight, so the band never holds Claude Code up.
 *
 * What it draws is the bridge's confirmed state, never the press. Each control is a `command`
 * envelope posted with `answer: "poll"`; its answer arrives in a later poll. A command stays
 * pending, and is posted again under the same id if its post failed or a later poll did not
 * bring its answer, until it is rejected (the message is toasted) or acked and the band holds the
 * state at the ack's revision. Mute shows the bridge's value with a pending cue meanwhile: unlike
 * the device holding the mic, the band never flips the displayed mute itself. A new bridge run
 * voids the band's cursors and every pending command before its state is drawn.
 *
 * Binding is the person's act, never the band's: `session.bind` is sent from the Bind here
 * button's press and from nowhere else (no tick, poll, state change, session change or session
 * start). The bridge cannot tell a press from any local process that claims the `control` role,
 * so this is the band's own guarantee, and the only thing that makes a band's bind mean that
 * someone asked for it here.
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
 */
import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { VoiceStatus } from "../types";
import {
  BRIDGE_ORIGIN,
  SURFACE_COMMANDS_URL,
  bindSessionCommand,
  focusPageCommand,
  hangUpCommand,
  pageWasFocused,
  parseSnapshot,
  postedCommand,
  setMutedCommand,
  snapshotUrl,
  type BandCommand,
  type BridgeState,
  type PollCursor,
  type SurfaceIdentity,
} from "./surface";

/** The companion page, served by the bridge at its root. */
const PAGE_URL = BRIDGE_ORIGIN;
/** Spoken-request handoff (packages/server src/http/requests-api.ts). */
const REQUEST_CLAIM_URL = `${BRIDGE_ORIGIN}/api/requests/claim`;
const REQUEST_DELIVERED_URL = `${BRIDGE_ORIGIN}/api/requests/delivered`;
const REQUEST_DROPPED_URL = `${BRIDGE_ORIGIN}/api/requests/dropped`;
/**
 * The band's one clock. Each tick polls when a poll is due and, while bound here, asks for a
 * spoken request. Claude Code's clock offers a fixed `every`, not a timeout that could be
 * rescheduled, so the slower cadence skips ticks rather than using a second timer.
 */
const TICK_MS = 1000;
/**
 * How often a band bound to this session polls, and how often it asks for a spoken request. It
 * must stay well inside the bridge's attach window (four seconds), or the bridge decides nobody
 * is claiming and posts to the inbox instead.
 */
const BOUND_POLL_MS = 1000;
/** How often any other band polls: cheap, since every session with the plugin runs a band. */
const UNBOUND_POLL_MS = 5000;
/** The bridge's limit on a dropped request's reason. */
const DROP_REASON_MAX = 500;
/** How long the band waits for the page to connect after the voice command before giving up. */
const ARM_MS = 90_000;
/** Microphone toggle faces: what the press does is the other one. */
const MIC_ON = "🎙";
const MIC_OFF = "🔇";
/** Drawn beside a control whose command waits for the bridge. */
const PENDING_CUE = "…";
/**
 * A call in progress: a telephone, drawn green while listening and red on the hang-up button,
 * as phone apps colour their call and end-call controls. A text glyph, not an emoji, so it takes
 * the colour.
 */
const PHONE = "☎";
/** The Open page button's face: a globe, for "open in the browser". */
const BROWSER = "🌐";
/**
 * The band's thinking wheel: one triangle stepping clockwise through the four corners, echoing
 * the companion page's wheel of four triangles, which also turns red while Claude works.
 */
const WHEEL_FRAMES = ["◥", "◢", "◣", "◤"] as const;
/** How often the wheel steps while a request is being worked on. */
const WHEEL_MS = 250;
/** Commands that open the companion page; the band shows as soon as one runs. */
const VOICE_COMMANDS = new Set(["vox:voice", "voice"]);

/**
 * Who this band is to the bridge, for as long as the module is loaded: the same across `/clear`
 * and resume, new on a reload. It is the band's one identity on every transport it uses.
 */
const BAND_SURFACE: SurfaceIdentity = {
  host: "claude-code",
  role: "control",
  id: `band-${crypto.randomUUID()}`,
};

const status = atom({ plugin: "vox", key: "status" } as const, null);
const armedUntil = atom({ plugin: "vox", key: "armedUntil" } as const, null);
const wheelFrame = atom({ plugin: "vox", key: "wheelFrame" } as const, 0);

const OFFLINE: VoiceStatus = {
  reachable: false,
  boundLabel: null,
  boundHere: false,
  voiceConnected: false,
  muted: false,
  mutePending: false,
  working: false,
  pendingTool: null,
  remoteLink: "none",
  bindPending: false,
};

/** A spoken request the bridge handed this session: its delegation id and the envelope to submit. */
interface SpokenRequest {
  id: string;
  text: string;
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
    return typeof id === "string" && typeof envelope === "string" ? { id, text: envelope } : null;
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
  ack: { readonly rev: number; readonly result: unknown } | null;
}

/** The band's link to the bridge: what it holds, what it has processed, what it waits for. */
interface BandLink {
  /** The last state read, with the run and revision it belongs to; null before the first. */
  held: { readonly run: string; readonly rev: number; readonly state: BridgeState } | null;
  /** The highest answer sequence processed in `held.run`. */
  seen: number;
  /** Whether the last poll got a well-formed snapshot; null before any poll ended. */
  reachable: boolean | null;
  /** Commands waiting for the bridge, by command id, oldest first. */
  readonly pending: Map<string, PendingCommand>;
  /** When the last poll started (the clock's milliseconds); null before the first. */
  lastPollAt: number | null;
  /** How many polls have started. */
  pollsStarted: number;
  /** Whether a poll is in flight; one at a time, so a slow bridge cannot stack them. */
  polling: boolean;
}

/** Which remote-link wording the state calls for, where remote links are configured. */
function remoteLinkOf(state: BridgeState): VoiceStatus["remoteLink"] {
  if (!state.features.remoteLinks) return "none";
  if (state.call.phase !== "idle" && state.call.media === "phone") return "joined";
  return state.remoteLink != null ? "pending" : "none";
}

/** Which of the band's controls have a command waiting for the bridge. */
function pendingCues(link: BandLink): Pick<VoiceStatus, "mutePending" | "bindPending"> {
  const names = [...link.pending.values()].map((p) => p.command.name);
  return {
    mutePending: names.includes("call.setMuted"),
    bindPending: names.includes("session.bind"),
  };
}

/** What the band draws for `link`, seen from the session `sessionId`. */
function viewOf(link: BandLink, sessionId: string): VoiceStatus {
  const { mutePending, bindPending } = pendingCues(link);
  if (link.reachable !== true || link.held === null) return OFFLINE;
  const { state } = link.held;
  return {
    reachable: true,
    boundLabel: state.session?.label ?? null,
    boundHere: state.session !== null && state.session.id === sessionId,
    voiceConnected: state.call.phase === "live" || state.call.phase === "ending",
    muted: state.muted,
    mutePending,
    working: state.agent.requests.length > 0,
    pendingTool: state.permission?.toolName ?? null,
    remoteLink: remoteLinkOf(state),
    bindPending,
  };
}

/**
 * The call's state, worded for a glance. A listening call is shown by the green phone (`inCall`)
 * rather than a word, and a request being worked on by the turning wheel (`working`); `text`
 * carries whatever still needs words (a permission wait, mute, the remote link), and may be empty.
 */
interface CallLine {
  inCall: boolean;
  working: boolean;
  text: string;
  color: "green" | "yellow" | undefined;
}

function describe(s: VoiceStatus, isArmed: boolean): CallLine {
  if (!s.voiceConnected) {
    const base = { inCall: false, working: false };
    if (s.remoteLink === "pending")
      return { ...base, text: "remote link ready · waiting for the phone", color: "yellow" };
    return isArmed
      ? { ...base, text: "opening the page and connecting…", color: "yellow" }
      : { ...base, text: "voice off", color: undefined };
  }
  // A phone opening a link that waits during this call takes the call over; say so.
  const remote =
    s.remoteLink === "joined"
      ? "remote page joined"
      : s.remoteLink === "pending"
        ? "remote link ready (opening it moves this call to the phone)"
        : "";
  const withRemote = (text: string): string =>
    [text, remote].filter((part) => part !== "").join(" · ");
  if (s.pendingTool !== null) {
    return {
      inCall: true,
      working: false,
      text: withRemote(`waiting for permission: ${s.pendingTool}`),
      color: "yellow",
    };
  }
  if (s.muted)
    return { inCall: true, working: s.working, text: withRemote("muted"), color: "yellow" };
  return { inCall: true, working: s.working, text: remote, color: "green" };
}

/**
 * Writes what the band draws, if it changed. Before any poll has ended the band knows nothing
 * of the bridge, so only the pending cues are brought up to date.
 */
async function publish($: EngineInterface, link: BandLink): Promise<void> {
  if (link.reachable === null) {
    const cues = pendingCues(link);
    await update($, status, (s) => (s === null ? s : { ...s, ...cues }));
    return;
  }
  const fresh = viewOf(link, await $.session.id());
  // Once the call is up the band no longer needs the arming from the command.
  if (fresh.voiceConnected && fresh.boundHere && (await read($, armedUntil)) !== null) {
    await update($, armedUntil, () => null);
  }
  const previous = await read($, status);
  if (JSON.stringify(previous) !== JSON.stringify(fresh)) await update($, status, () => fresh);
}

/**
 * Posts a pending command. Resolves whether the bridge accepted it; one it did not stays
 * pending for the next tick to post again.
 */
async function post($: EngineInterface, link: BandLink, pending: PendingCommand): Promise<boolean> {
  try {
    const res = await $.http.fetch(SURFACE_COMMANDS_URL, {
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

/**
 * Sends a command from a press: pending from now until the bridge answers it.
 */
async function send($: EngineInterface, link: BandLink, command: BandCommand): Promise<boolean> {
  const pending: PendingCommand = { command, acceptedAfterPoll: null, ack: null };
  link.pending.set(command.id, pending);
  const accepted = await post($, link, pending);
  await publish($, link);
  return accepted;
}

/**
 * Posts again every pending command whose post failed or whose answer a later poll did not bring.
 */
async function retry($: EngineInterface, link: BandLink): Promise<void> {
  for (const pending of [...link.pending.values()]) {
    if (pending.ack === null && pending.acceptedAfterPoll === null) await post($, link, pending);
  }
}

/**
 * What the band does once a command has taken effect.
 */
async function settled($: EngineInterface, pending: PendingCommand): Promise<void> {
  // The bridge raises the tab that already shows the page (one tab per call); only when no
  // browser has it is a fresh one opened.
  if (pending.command.name === "page.focus" && !pageWasFocused(pending.ack?.result)) {
    try {
      await $.process.run(["open", PAGE_URL]);
    } catch {
      $.ui.toast(`Open ${PAGE_URL} in your browser`);
    }
  }
}

/**
 * Asks the bridge to raise the page's tab (opening the page if no tab takes focus, once the ack
 * says so). When the bridge does not take the command, the band says where the page is instead:
 * a focus is not tried again later, since the page jumping forward then would surprise.
 */
async function focusPage($: EngineInterface, link: BandLink): Promise<void> {
  const command = focusPageCommand(crypto.randomUUID());
  if (await send($, link, command)) return;
  link.pending.delete(command.id);
  await publish($, link);
  $.ui.toast(`Open ${PAGE_URL} in your browser`);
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
    try {
      const res = await $.http.fetch(snapshotUrl(BAND_SURFACE, cursor));
      snapshot = res.ok ? parseSnapshot(res.text) : null;
    } catch {
      snapshot = null;
    }
    if (snapshot === null) {
      link.reachable = false;
      return;
    }
    if (link.held?.run !== snapshot.run) {
      // A new bridge run: nothing the band held or waited for means anything to it.
      link.held = null;
      link.seen = 0;
      link.pending.clear();
    }
    if (snapshot.state !== undefined) {
      link.held = { run: snapshot.run, rev: snapshot.rev, state: snapshot.state };
    }
    if (link.held === null) {
      // The bridge left the state out although the band holds none; ask afresh next time.
      link.reachable = false;
      return;
    }
    link.reachable = true;
    for (const { seq, envelope } of snapshot.answers) {
      if (seq <= link.seen) continue;
      link.seen = seq;
      const pending = link.pending.get(envelope.commandId);
      if (pending === undefined) continue;
      if (envelope.type === "rejected") {
        link.pending.delete(envelope.commandId);
        $.ui.toast(envelope.message);
      } else {
        pending.ack = { rev: envelope.rev, result: envelope.result };
      }
    }
    for (const [id, pending] of [...link.pending]) {
      if (pending.ack !== null) {
        if (pending.ack.rev <= link.held.rev) {
          link.pending.delete(id);
          await settled($, pending);
        }
      } else if (pending.acceptedAfterPoll !== null && started > pending.acceptedAfterPoll) {
        pending.acceptedAfterPoll = null;
      }
    }
  } finally {
    link.polling = false;
    await publish($, link);
  }
}

/**
 * How often the band polls now: each second while the bridge is bound to this session or a
 * command waits for its answer, otherwise every five seconds.
 */
async function pollEvery($: EngineInterface, link: BandLink): Promise<number> {
  if (link.pending.size > 0) return BOUND_POLL_MS;
  const session = link.reachable === true ? link.held?.state.session : null;
  const bound = session != null && session.id === (await $.session.id());
  return bound ? BOUND_POLL_MS : UNBOUND_POLL_MS;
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
  const link: BandLink = {
    held: null,
    seen: 0,
    reachable: null,
    pending: new Map(),
    lastPollAt: null,
    pollsStarted: 0,
    polling: false,
  };
  // A spoken request shows as what was said, not as the envelope that carried it, however the
  // envelope reached this session (posted directly, or relayed by another session). The full
  // text stays in the transcript (ctrl+o), so nothing is lost.
  //
  // A row another session sent (`from` set) is drawn compact even when it reports expanded: the
  // desktop's "Message from another session" label reports any body that fits its cap as
  // expanded, so there the flag does not mean ctrl+o. Only a row typed or posted directly keeps
  // its full text in the expanded view.
  on("ui.render", { component: "UserMessage" }, ($, e, next) => {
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

  on("session.start", async ($, e, next) => {
    // Submits a claimed request as the user's turn and tells the bridge whether it entered. A
    // request claimed mid-turn waits here for that turn to end, so the claim loop does not wait
    // on it: polling must go on, or the bridge stops handing requests to this session.
    const submit = async (sessionId: string, request: SpokenRequest): Promise<void> => {
      let dropped: string | null;
      try {
        const result = await $.prompt.submit({ text: request.text, asUser: true });
        dropped = result.drop ?? null;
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
        await $.http.fetch(report.url, {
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
    const claim = async (): Promise<void> => {
      if (claiming) return;
      const s = await read($, status);
      if (s === null || !s.reachable || !s.boundHere) return;
      claiming = true;
      try {
        const sessionId = await $.session.id();
        const res = await $.http.fetch(REQUEST_CLAIM_URL, {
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
      void tick($, link);
      void claim();
    });
    // Turn the wheel only while a request is being worked on in a live call here, so an idle
    // band never redraws on the timer.
    $.clock.every(WHEEL_MS, () => {
      void (async () => {
        const s = await read($, status);
        if (s?.voiceConnected === true && s.boundHere && s.working) {
          await update($, wheelFrame, (frame) => (frame + 1) % WHEEL_FRAMES.length);
        }
      })();
    });
    return next(e);
  });

  // The voice command opens the page; show the band at once so the link is there while the
  // page connects.
  on("command.run", async ($, e, next) => {
    if (VOICE_COMMANDS.has(e.command)) {
      const until = (await $.clock.now()) + ARM_MS;
      await update($, armedUntil, () => until);
    }
    return next(e);
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const s = await read($, status);
    if (e.props.hasSurvey || s === null) return next(e);
    const armed = await read($, armedUntil);
    const isArmed = armed !== null && armed > (await $.clock.now());
    const isLive = s.reachable && s.boundHere && s.voiceConnected;
    const hasRemoteLink = s.reachable && s.boundHere && s.remoteLink !== "none";
    if (!isLive && !isArmed && !hasRemoteLink && !s.reachable) return next(e);

    const { Box, Text, Button } = $.ui.resolve(e);
    const line = describe(s, isArmed);
    const frame =
      WHEEL_FRAMES[(await read($, wheelFrame)) % WHEEL_FRAMES.length] ?? WHEEL_FRAMES[0];
    const cue = <Text dimColor>{PENDING_CUE}</Text>;
    const openPage = (): void => {
      void focusPage($, link);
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
    const disconnect = (): void => {
      void update($, armedUntil, () => null);
      void send($, link, hangUpCommand(crypto.randomUUID()));
    };
    // The one place a band sends session.bind: this press, naming the session as it is now.
    const bindHere = (): void => {
      if (s.bindPending) return;
      void (async () => {
        const sessionId = await $.session.id();
        await send($, link, bindSessionCommand(crypto.randomUUID(), sessionId));
      })();
    };
    const openButton = (
      <Button key="open" label="Open page" onPress={openPage}>
        {BROWSER}
      </Button>
    );
    if (!isLive && !isArmed && !hasRemoteLink) {
      // The bridge is up with no call for this session. Open page only where the bridge is bound
      // here: elsewhere the page would voice the other session.
      if (!s.boundHere) {
        const where = s.boundLabel === null ? "not bound to a session" : `bound to ${s.boundLabel}`;
        return (
          <Box justifyContent="space-between" width="100%">
            <Text dimColor>voice · bridge on · {where}</Text>
            {s.bindPending ? (
              <Button key="bind-here" label="Bind here" onPress={bindHere}>
                Bind here {cue}
              </Button>
            ) : (
              <Button key="bind-here" label="Bind here" onPress={bindHere} />
            )}
          </Box>
        );
      }
      return (
        <Box justifyContent="space-between" width="100%">
          <Text dimColor>voice · bridge on · no call</Text>
          {openButton}
        </Box>
      );
    }
    // Hanging up ends a call or the wait for one; it does nothing to a pending remote link.
    const canDisconnect = s.voiceConnected || isArmed;
    const micFace = s.muted ? MIC_OFF : MIC_ON;
    // What the call is doing on the left, its controls on the right: the green phone while the
    // call is up, the wheel while Claude works on a request, and words only for what needs them.
    // The buttons are glyphs; each keeps a spoken-word `label` that names the control. The
    // microphone toggle shows the bridge's mute, with the pending cue while a press waits.
    return (
      <Box justifyContent="space-between" width="100%">
        <Box>
          <Text dimColor>voice </Text>
          {line.inCall ? <Text color="green">{PHONE}</Text> : null}
          {line.working ? <Text color="red"> {frame}</Text> : null}
          {line.text === "" ? null : (
            <Text {...(line.color === undefined ? {} : { color: line.color })}>
              {line.inCall ? ` · ${line.text}` : line.text}
            </Text>
          )}
        </Box>
        <Box gap={1}>
          {openButton}
          {s.voiceConnected ? (
            s.mutePending ? (
              <Button key="mute" label={micFace} onPress={toggleMute}>
                {micFace}
                {cue}
              </Button>
            ) : (
              <Button key="mute" label={micFace} onPress={toggleMute} />
            )
          ) : null}
          {canDisconnect ? (
            <Button key="disconnect" label="Hang up" onPress={disconnect}>
              <Text color="red">{PHONE}</Text>
            </Button>
          ) : null}
        </Box>
      </Box>
    );
  });
};
