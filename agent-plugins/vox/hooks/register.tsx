/**
 * Agent Vox status band: a one-line bar above the prompt that appears when the voice
 * command runs and stays while the call is live on this session. It opens the companion page
 * on request, shows what the call is doing (connecting; a green phone while the call is up; a
 * turning wheel while Claude works on a request; words for a permission wait, mute or the
 * remote link) and hangs the call up from the terminal. Its controls are glyphs (a globe, the
 * microphone, a red phone) whose labels name them. It also shows while a disposable remote link
 * waits for a phone; that link cannot be cancelled from here, so with no call up and nothing
 * connecting the band offers no hang-up button. The bridge
 * is polled over HTTP every few seconds. While it runs with no call, the band is one dim line
 * saying so (and which session it is bound to, when that is another one), so a quiet bar still
 * tells whether the bridge is up; only when the bridge is down does the band draw nothing.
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
import type { Register } from "claude-code";

import type { VoiceStatus } from "../types";

/** Where the local bridge listens; matches packages/server's default port. */
const PAGE_URL = "http://127.0.0.1:7331";
const STATE_URL = `${PAGE_URL}/api/state`;
const VOICE_END_URL = `${PAGE_URL}/api/voice/end`;
const VOICE_MUTE_URL = `${PAGE_URL}/api/voice/mute`;
const PAGE_FOCUS_URL = `${PAGE_URL}/api/page/focus`;
/** Spoken-request handoff (packages/server src/http/requests-api.ts). */
const REQUEST_CLAIM_URL = `${PAGE_URL}/api/requests/claim`;
const REQUEST_DELIVERED_URL = `${PAGE_URL}/api/requests/delivered`;
const REQUEST_DROPPED_URL = `${PAGE_URL}/api/requests/dropped`;
/** How often the bridge is asked for its state. */
const POLL_MS = 3000;
/**
 * How often a session the bridge is bound to asks for a spoken request. It is short so a request
 * starts promptly. It must also stay well inside the bridge's attach window (four seconds), or
 * the bridge decides nobody is polling and posts to the inbox instead.
 */
const CLAIM_MS = 1000;
/** The bridge's limit on a dropped request's reason. */
const DROP_REASON_MAX = 500;
/** How long the band waits for the page to connect after the voice command before giving up. */
const ARM_MS = 90_000;
/** Microphone toggle faces: what the press does is the other one. */
const MIC_ON = "🎙";
const MIC_OFF = "🔇";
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

const status = atom({ plugin: "vox", key: "status" } as const, null);
const armedUntil = atom({ plugin: "vox", key: "armedUntil" } as const, null);
const wheelFrame = atom({ plugin: "vox", key: "wheelFrame" } as const, 0);

/** Shape of the bridge's `/api/state` answer (only the fields the band reads). */
interface BridgeState {
  boundSession: { label: string; sessionId: string | null } | null;
  voiceConnected: boolean;
  voiceMuted: boolean;
  activeDelegationId: string | null;
  pendingPermission: { toolName: string } | null;
  /** Remote-link mailbox; null when the bridge has no bucket configured. */
  mailbox: {
    pending: { id: string; link: string; expiresAt: string } | null;
    remoteLive: boolean;
  } | null;
}

const OFFLINE: VoiceStatus = {
  reachable: false,
  boundLabel: null,
  boundHere: false,
  voiceConnected: false,
  muted: false,
  working: false,
  pendingTool: null,
  remoteLink: "none",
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

function parseState(text: string): BridgeState | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    return value as BridgeState;
  } catch {
    return null;
  }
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
 * Who the spoken line says spoke: the call's user by name, or "You" when the call carried no
 * name, since the person reading the terminal is the person on the call.
 */
function speakerLabel(who: string | undefined): string {
  return who === undefined || who === UNNAMED_SPEAKER ? "You" : who;
}
/** Any other envelope of the bridge's (a resume, a future kind): the tag alone identifies it. */
const ENVELOPE_RE = /^\[agentvox · (?<kind>[^\]\s]+)[^\]]*\]/m;

export const register: Register = (on) => {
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
    const spoken = DELEGATION_RE.exec(e.props.text);
    const { Box, Text } = $.ui.resolve(e);
    if (spoken?.groups !== undefined) {
      const said = spoken.groups["said"] ?? "";
      const who = speakerLabel(spoken.groups["who"]);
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
    // The id is read on every poll, not once here: a resume or /clear carries the session on
    // under a new id without another session.start, and a stale id would never match the bind.
    const poll = async (): Promise<void> => {
      let fresh: VoiceStatus;
      try {
        const sessionId = await $.session.id();
        const res = await $.http.fetch(STATE_URL);
        const state = res.ok ? parseState(res.text) : null;
        fresh =
          state === null
            ? OFFLINE
            : {
                reachable: true,
                boundLabel: state.boundSession?.label ?? null,
                boundHere: state.boundSession?.sessionId === sessionId,
                voiceConnected: state.voiceConnected,
                muted: state.voiceMuted,
                working: state.activeDelegationId !== null,
                pendingTool: state.pendingPermission?.toolName ?? null,
                remoteLink: state.mailbox?.remoteLive
                  ? "joined"
                  : state.mailbox?.pending != null
                    ? "pending"
                    : "none",
              };
      } catch {
        fresh = OFFLINE;
      }
      // Once the call is up the band no longer needs the arming from the command.
      if (fresh.voiceConnected && fresh.boundHere && (await read($, armedUntil)) !== null) {
        await update($, armedUntil, () => null);
      }
      const previous = await read($, status);
      if (JSON.stringify(previous) !== JSON.stringify(fresh)) await update($, status, () => fresh);
    };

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
    // so a slow answer cannot stack requests.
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
        // The bridge is down or restarting; the state poll notices and stops the claims.
      } finally {
        claiming = false;
      }
    };

    void poll();
    $.clock.every(POLL_MS, () => {
      void poll();
    });
    $.clock.every(CLAIM_MS, () => {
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
    // The bridge raises the tab that already shows the page (one tab per call); only when no
    // browser has it is a fresh one opened.
    const openPage = (): void => {
      $.http
        .fetch(PAGE_FOCUS_URL, { method: "POST" })
        .then((res) =>
          res.ok && res.text.includes('"focused":true')
            ? undefined
            : $.process.run(["open", PAGE_URL]),
        )
        .catch(() => {
          $.ui.toast(`Open ${PAGE_URL} in your browser`);
        });
    };
    const toggleMute = (): void => {
      $.http
        .fetch(VOICE_MUTE_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ muted: !s.muted }),
        })
        .catch(() => {
          $.ui.toast("The voice bridge did not answer.");
        });
    };
    const disconnect = (): void => {
      void update($, armedUntil, () => null);
      $.http.fetch(VOICE_END_URL, { method: "POST" }).catch(() => {
        $.ui.toast("The voice bridge did not answer; hang up from the page.");
      });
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
          <Box>
            <Text dimColor>voice · bridge on · {where}</Text>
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
    // What the call is doing on the left, its controls on the right: the green phone while the
    // call is up, the wheel while Claude works on a request, and words only for what needs them.
    // The buttons are glyphs; each keeps a spoken-word `label` that names the control. The
    // microphone toggle shows the call's mute state, which the band and the page share.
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
            <Button key="mute" label={s.muted ? MIC_OFF : MIC_ON} onPress={toggleMute} />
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
