/**
 * What the companion page shows, derived from what it knows. The page is the microphone and
 * speaker for one call; it shows that call as a pipeline of four nodes read left to right like a
 * network diagnostic (microphone, voice model, the laptop, Claude session), a visualiser that
 * makes "you are being heard" and "the model is speaking" visible, and one status line.
 *
 * During a live call the visualiser and status line also say what the call is doing, so a person
 * can see why it behaves as it does: in standby (the voice model paused until they speak), waiting
 * on Claude, waiting for a permission answer, or moving to a phone ({@link CallView.inference},
 * {@link CallView.activity}).
 *
 * This module is DOM-free so the derivation rules can be unit tested; `main.ts` renders the
 * result. It owns no state: every call to {@link deriveCallView} starts from a full
 * {@link CallFacts} snapshot.
 *
 * The bridge's side of the facts is the domain {@link BridgeState}, whatever carried it to the
 * page. The phone copy of the page (opened from a remote link) has no direct line to the laptop.
 * During its call it reads the bridge's state from the mailbox, which feeds the bridge and session
 * nodes as the laptop page's own connection does; outside a call those nodes read as "unknown"
 * there, never "down".
 */
import { callDropDetail, type CallDropReason } from "@agtvox/contracts";
import type { MicrophoneSwitchProblem } from "./microphone-problem.js";
import type { VoiceState } from "./voice-state.js";
import type { BridgeState } from "@agtvox/contracts";

/** How one pipeline node reads. "unknown" means this page cannot observe it at all. */
export type NodeState = "off" | "connecting" | "on" | "warning" | "unknown";

/** The four stages of the call, left to right. */
export type NodeId = "mic" | "voice" | "bridge" | "session";

/** How the link between two adjacent nodes is drawn. A "broken" link is the diagnosis. */
export type LinkState = "solid" | "pending" | "idle" | "broken";

/** One node as rendered: its state, and the sentence a hover or long-press reveals. */
export interface PipelineNode {
  readonly id: NodeId;
  readonly state: NodeState;
  /** One line for the tooltip and for assistive tech, e.g. "Microphone: on, muted". */
  readonly description: string;
  /** Only the microphone has this: it is capturing but muted. */
  readonly muted: boolean;
}

/**
 * Whether the live call's voice model is running (`active`) or paused until the user speaks
 * (`standby`), read from the bridge's `call.standby`. `active` also covers a call that never
 * pauses because standby is off.
 */
export type CallInference = "active" | "standby";

/** The main surface: bars while the user is heard, rings while the model speaks, dots otherwise. */
export type VisualMode = "hearing" | "replying" | "quiet";

/**
 * Tone of the status line: `standby` while the voice model is paused until the user speaks,
 * `attention` while Claude waits on the user (a permission question).
 */
export type StatusTone = "hearing" | "replying" | "muted" | "pending" | "problem" | "standby" | "attention";

/**
 * What the live call on this page is doing beyond who is audible, as the visualiser draws it:
 *  - `listening`: awake with nothing pending;
 *  - `working`: Claude has at least one spoken request in flight;
 *  - `moving`: a phone is taking this laptop's call over and the laptop still carries it;
 *  - `permission`: Claude holds a permission question for a spoken answer.
 * Each wins over the ones above it. A permission question comes last because it is the only one
 * that waits on the user; a move finishes by itself.
 */
export type CallActivity = "listening" | "working" | "moving" | "permission";

/**
 * Tone of the delivery line: `pending` while a request is on its way to Claude, `working` once
 * Claude has taken it up, `problem` when the last request never arrived.
 */
export type RequestDeliveryTone = "pending" | "working" | "problem";

/** Which full-page screen replaces the call view, if any. */
export type Screen =
  | { readonly kind: "call" }
  | { readonly kind: "start"; readonly label: string; readonly hint: string | null }
  | { readonly kind: "ended"; readonly title: string; readonly detail: string }
  | { readonly kind: "duplicate"; readonly canRaise: boolean };

/** The bridge as the page sees it. */
export interface BridgeFacts {
  /**
   * "open": the bridge's updates (or, on the phone, mailbox status) arriving; "lost": errored or
   * stale; "waiting": not yet heard from.
   */
  readonly stream: "waiting" | "open" | "lost";
  /** The bridge's last state; null until the first one. Kept when lost, as the last known. */
  readonly state: BridgeState | null;
}

/** Everything the page knows at one moment. */
export interface CallFacts {
  /** This page's last unexpected end, retained after a phone stops following its mailbox. */
  readonly dropped?: CallDropReason;
  /** "local": served by the bridge. "remote": the phone copy opened from a remote link. */
  readonly mode: "local" | "remote";
  readonly voice: VoiceState;
  /** The microphone as the voice client reports it. */
  readonly microphone: "off" | "on" | "denied";
  /**
   * Why the microphone is not following the system's default input, when moving to it failed;
   * null otherwise, which is every ordinary call.
   */
  readonly microphoneProblem: MicrophoneSwitchProblem | null;
  /** WebRTC peer connection health while a call is up; "unstable" while it tries to recover. */
  readonly peer: "ok" | "unstable";
  readonly muted: boolean;
  /** Who is audible right now, judged from the two audio streams' levels. */
  readonly speaking: "user" | "assistant" | null;
  /** The browser refused to play the model's audio until the user taps. */
  readonly needsAudioTap: boolean;
  /** The last problem reported for this attempt, already worded for the user. */
  readonly error: string | null;
  /** What the page knows of the bridge; null on the phone copy outside a call. */
  readonly bridge: BridgeFacts | null;
  /** The page's own lifecycle: still useful, finished, or deferring to another tab. */
  readonly page: "active" | "ended" | "duplicate";
  /** Local media was released and the bridge is settling the end of the call. */
  readonly awaitingEnding?: boolean;
  /** How the page ended, when it did: hung up, or its call moved to a phone. */
  readonly endedHow: "ended" | "moved" | null;
  /** Why the page ended, when it did. */
  readonly endedDetail: string | null;
  /** A remote link carries one call: once used, there is nothing left to start. */
  readonly linkSpent: boolean;
  /**
   * Why the bridge would not give this phone the call, if it would not: `busy`, another phone
   * already holds the bridge's call; `taken`, another phone opened this same link first;
   * `stopping`, the laptop's Agent Vox has agreed to stop. `start-failed`, voice setup failed.
   */
  readonly linkRefused: "busy" | "taken" | "stopping" | "start-failed" | null;
  /**
   * A mute press on this page has not yet been recorded by the bridge. The press already acted on
   * the microphone; this only drives a cue, never what the button says.
   */
  readonly muteSyncing: boolean;
}

/** What the page renders. */
export interface CallView {
  readonly screen: Screen;
  /** The bound session's label beside the local Call button, while the bridge state is current. */
  readonly callDestination: string | null;
  readonly nodes: readonly PipelineNode[];
  /** `links[i]` joins `nodes[i]` and `nodes[i + 1]`. */
  readonly links: readonly LinkState[];
  /**
   * Whether every node is on, so the pipeline needs no attention and can recede. A muted
   * microphone still counts as on: muting is a choice, not a fault.
   */
  readonly healthy: boolean;
  /**
   * Whether Claude is working on a spoken request right now (the bridge has handed it over and
   * Claude has not finished), so the visualiser's reel turns. It pauses while Claude waits for a
   * permission, and stays still when the bridge cannot be heard from or the session is gone.
   */
  readonly claudeWorking: boolean;
  /**
   * The secondary line answering "did Claude receive that?", about the oldest spoken request in
   * flight; null when there is nothing to say, and always null while the bridge cannot be heard
   * from, since a stale delivery state must not read as current. It sits beside the call's own
   * {@link CallView.status}, never in place of it.
   */
  readonly requestDelivery: { readonly tone: RequestDeliveryTone; readonly text: string } | null;
  readonly visual: VisualMode;
  readonly status: { readonly text: string; readonly tone: StatusTone };
  /** Whether Mute and End can be pressed. */
  readonly canMute: boolean;
  readonly canEnd: boolean;
  /**
   * Whether the local page may mint a remote link now, and a line about what the link will do.
   * During the laptop's own call a link moves that call to the phone that opens it; while a
   * phone holds the call the bridge refuses to mint, so the page says so instead of offering a
   * button that can only fail.
   */
  readonly remoteLink: { readonly canMint: boolean; readonly hint: string | null };
  /** Whether the mute button shows its syncing cue; see {@link CallFacts.muteSyncing}. */
  readonly muteSyncing: boolean;
  /**
   * Whether the voice model of the call this page carries is running or in standby, as the bridge
   * last said; null when this page carries no live call, when the bridge cannot be heard from
   * (a stale standby must not read as current) or when an older bridge does not report it.
   */
  readonly inference: CallInference | null;
  /**
   * What the call this page carries is doing ({@link CallActivity}); null when it carries no live
   * call. Read from the bridge only while it can be heard from; otherwise `listening`.
   */
  readonly activity: CallActivity | null;
}

const UNKNOWN_FROM_PHONE = "unknown from this phone";

function micNode(f: CallFacts): PipelineNode {
  const base = { id: "mic" as const, muted: false };
  if (f.microphone === "denied") return { ...base, state: "warning", description: "Microphone: permission refused" };
  if (f.microphone === "on") {
    // Stated as a warning so the status line says it in words; the call itself carries on.
    if (f.microphoneProblem === "lost") {
      return { ...base, state: "warning", muted: f.muted, description: "Microphone: disconnected, and no other could be opened" };
    }
    if (f.microphoneProblem === "kept-previous") {
      return { ...base, state: "warning", muted: f.muted, description: "Microphone: couldn't switch to the new one, still using the previous one" };
    }
    return f.muted
      ? { ...base, state: "on", muted: true, description: "Microphone: on, muted" }
      : { ...base, state: "on", description: "Microphone: on" };
  }
  if (f.voice === "connecting") return { ...base, state: "connecting", description: "Microphone: asking for permission" };
  return { ...base, state: "off", description: "Microphone: off" };
}

function voiceNode(f: CallFacts): PipelineNode {
  const base = { id: "voice" as const, muted: false };
  switch (f.voice) {
    case "live":
      return f.peer === "unstable"
        ? { ...base, state: "warning", description: "Voice model: connection lost, retrying" }
        : { ...base, state: "on", description: "Voice model: on" };
    case "connecting":
      return { ...base, state: "connecting", description: "Voice model: connecting" };
    case "closing":
      return { ...base, state: "connecting", description: "Voice model: finishing the call" };
    case "idle":
      return f.error !== null
        ? { ...base, state: "warning", description: `Voice model: ${f.error}` }
        : { ...base, state: "off", description: "Voice model: off" };
  }
}

function bridgeNode(f: CallFacts): PipelineNode {
  const base = { id: "bridge" as const, muted: false };
  if (f.bridge === null) return { ...base, state: "unknown", description: `Your laptop: ${UNKNOWN_FROM_PHONE}` };
  switch (f.bridge.stream) {
    case "open":
      return { ...base, state: "on", description: "Your laptop: on" };
    case "waiting":
      return { ...base, state: "connecting", description: "Your laptop: connecting" };
    case "lost":
      return { ...base, state: "warning", description: "Your laptop: unreachable, retrying" };
  }
}

function sessionNode(f: CallFacts): PipelineNode {
  const base = { id: "session" as const, muted: false };
  if (f.bridge === null) return { ...base, state: "unknown", description: `Claude session: ${UNKNOWN_FROM_PHONE}` };
  const state = f.bridge.state;
  // Without the bridge the last known session state is stale, so it is not claimed.
  if (f.bridge.stream !== "open" || state === null) {
    return { ...base, state: "unknown", description: "Claude session: unknown while your laptop is unreachable" };
  }
  // The node shows only whether the session is connected: bound and still running. Whether Claude
  // is working is the thinking wheel's job.
  const session = state.session;
  const placement = state.call.placement;
  if (placement?.status === "waiting" && placement.sessionLabel !== undefined) {
    return { ...base, state: "connecting", description: `Claude session: ${placement.sessionLabel}, waiting for pickup` };
  }
  if (session === null) return { ...base, state: "off", description: "Claude session: none bound" };
  if (!session.reachable) {
    return { ...base, state: "warning", description: `Claude session: ${session.label}, disconnected` };
  }
  // Hooks fire only when Claude acts, so silence before any request is expected, not a fault. It
  // becomes evidence once Claude has a request and still no hook has come: a request taken up
  // (the plugin can report that without any hook, and without hooks it would read as "working"
  // forever), or one that ended undelivered.
  if (!session.activitySeen && (heldWithoutHooks(state) || state.agent.lastEnded?.delivery === "undelivered")) {
    return { ...base, state: "warning", description: `Claude session: ${session.label}, never heard from` };
  }
  return { ...base, state: "on", description: `Claude session: ${session.label}, connected` };
}

/** Whether the session has taken up a spoken request: Claude is acting on it, so hooks should fire. */
function heldWithoutHooks(state: BridgeState): boolean {
  return state.agent.requests.some((r) => r.delivery === "taken-up");
}

/**
 * The link between two nodes reads as broken when the right-hand node has a problem the left
 * one does not explain, pending while it is being established, solid when both ends are on, and
 * idle (dotted) otherwise, including whenever either end is unknown.
 */
export function linkBetween(left: NodeState, right: NodeState): LinkState {
  if (left === "on" && right === "warning") return "broken";
  if (left === "on" && right === "on") return "solid";
  if (left === "unknown" || right === "unknown") return "idle";
  if (right === "connecting" || left === "connecting") return "pending";
  return "idle";
}

/** The bridge's state when it is current: its stream is open and it has sent one. */
function currentState(f: CallFacts): BridgeState | null {
  return f.bridge?.stream === "open" ? f.bridge.state : null;
}

/**
 * The bridge's current state when its call is the one this page carries: this page's media is
 * live and the bridge's call is on this page's device (the laptop for the local page, the phone
 * for a remote one). Right after a move to the phone the laptop's media can still read live while
 * the bridge's call is the phone's, and the laptop must not show that call's standby or question.
 */
function ownCallState(f: CallFacts): BridgeState | null {
  if (f.voice !== "live") return null;
  const state = currentState(f);
  const media = f.mode === "local" ? "laptop" : "phone";
  return state?.call.media === media ? state : null;
}

function inferenceFor(f: CallFacts): CallInference | null {
  const standby = ownCallState(f)?.call.standby;
  if (standby === undefined) return null;
  return standby.paused ? "standby" : "active";
}

function activityFor(f: CallFacts): CallActivity | null {
  if (f.voice !== "live") return null;
  const state = ownCallState(f);
  if (state === null) return "listening";
  if (state.permission !== null) return "permission";
  // Only the laptop page carrying the outgoing call has a move to show; a phone never does.
  if (f.mode === "local" && state.call.phoneHandover === "pending") return "moving";
  if (state.agent.requests.length > 0) return "working";
  return "listening";
}

/** The status line's words for a live call with nobody speaking, nothing wrong and the mic open. */
const ACTIVITY_STATUS: Readonly<Record<Exclude<CallActivity, "listening" | "working">, CallView["status"]>> = {
  moving: { text: "Moving to your phone…", tone: "pending" },
  permission: { text: "Claude is asking permission", tone: "attention" },
};
const STANDBY_STATUS: CallView["status"] = { text: "Standby · speak to resume", tone: "standby" };

function visualAndStatus(f: CallFacts, nodes: readonly PipelineNode[]): Pick<CallView, "visual" | "status"> {
  if (f.voice === "connecting") return { visual: "quiet", status: { text: "Connecting", tone: "pending" } };
  if (f.voice === "closing" || f.awaitingEnding === true) return { visual: "quiet", status: { text: "Ending the call", tone: "pending" } };
  if (f.voice === "idle") {
    return { visual: "quiet", status: { text: f.error ?? "Not in a call", tone: f.error !== null ? "problem" : "pending" } };
  }
  if (f.peer === "unstable") return { visual: "quiet", status: { text: "Reconnecting", tone: "pending" } };
  // The model's voice wins: it plays even while the microphone is muted.
  if (f.speaking === "assistant") return { visual: "replying", status: { text: "Replying", tone: "replying" } };
  if (f.muted) {
    return { visual: "quiet", status: activityFor(f) === "permission" ? { text: "Muted · Claude is asking permission", tone: "attention" } : { text: "Muted", tone: "muted" } };
  }
  const broken = nodes.find((n) => n.state === "warning");
  if (broken !== undefined) return { visual: "hearing", status: { text: broken.description, tone: "problem" } };
  const activity = activityFor(f);
  if (activity === "moving" || activity === "permission") return { visual: "hearing", status: ACTIVITY_STATUS[activity] };
  // Speech wakes a paused model, so "Hearing you" says it is waking; until then it is asleep.
  if (f.speaking === "user") return { visual: "hearing", status: { text: "Hearing you", tone: "hearing" } };
  if (inferenceFor(f) === "standby") return { visual: "hearing", status: STANDBY_STATUS };
  return { visual: "hearing", status: { text: "Listening", tone: "hearing" } };
}

function screenFor(f: CallFacts): Screen {
  if (f.page === "duplicate") return { kind: "duplicate", canRaise: f.mode === "local" };
  const dropped = f.endedHow === "moved" ? undefined : (f.bridge?.state?.call.dropped ?? f.dropped);
  if (dropped !== undefined) {
    // Media remains controllable until it has actually stopped, regardless of a received notice.
    if (f.voice !== "idle" && f.page === "ended") return { kind: "call" };
    if (f.voice === "idle") {
      // The laptop page starts the next call itself, whether the bridge told it of the drop or its
      // own media saw it; sending the user back to the terminal to press Call would be a step more.
      if (f.mode === "local") {
        return { kind: "start", label: "Start call", hint: `Your call dropped. ${callDropDetail(dropped, "start-here")}` };
      }
      return { kind: "ended", title: "Your call dropped", detail: callDropDetail(dropped, "fresh-link") };
    }
  }
  if (f.page === "ended") {
    const title = f.endedHow === "moved" ? "Call moved to your phone" : "Call ended";
    return { kind: "ended", title, detail: f.endedDetail ?? "You can close this tab." };
  }
  if (f.linkRefused === "taken" && f.voice === "idle") {
    return { kind: "ended", title: "This link is already in use on another phone", detail: "Ask for a new link on the laptop." };
  }
  if (f.linkRefused === "stopping" && f.voice === "idle") {
    return {
      kind: "ended",
      title: "Agent Vox on the laptop is stopping",
      detail: "Ask for a fresh link once it is running again.",
    };
  }
  if (f.linkRefused === "start-failed" && f.voice === "idle") {
    return {
      kind: "ended",
      title: "Couldn't start the call on your phone",
      detail: "Ask for a new link on the laptop.",
    };
  }
  if (f.linkRefused === "busy" && f.voice === "idle") {
    return {
      kind: "ended",
      title: "Another phone has this call",
      detail: "Ask the laptop for a fresh link once that call ends.",
    };
  }
  if (f.linkSpent && f.voice === "idle") {
    return {
      kind: "ended",
      title: "This link is used up",
      detail: f.error ?? "Ask the laptop for a fresh remote link.",
    };
  }
  if (f.awaitingEnding === true) return { kind: "call" };
  if (f.needsAudioTap) return { kind: "start", label: "Tap to start audio", hint: "The browser needs one tap first" };
  if (f.voice === "idle") return { kind: "start", label: "Start call", hint: f.error };
  return { kind: "call" };
}

/** Derives the whole view from one snapshot of facts. */
export function deriveCallView(f: CallFacts): CallView {
  const nodes = [micNode(f), voiceNode(f), bridgeNode(f), sessionNode(f)];
  const links = nodes.slice(1).map((right, i) => linkBetween(nodes[i]?.state ?? "off", right.state));
  const screen = screenFor(f);
  const callDestination = f.mode === "local" && screen.kind === "start" && screen.label === "Start call" &&
    f.bridge?.stream === "open" ? (f.bridge.state?.session?.label ?? null) : null;
  return {
    screen,
    callDestination,
    nodes,
    links,
    healthy: nodes.every((n) => n.state === "on"),
    claudeWorking: isClaudeWorking(f),
    requestDelivery: requestDeliveryFor(f),
    ...visualAndStatus(f, nodes),
    canMute: f.voice === "live",
    canEnd: f.voice === "live" || f.voice === "connecting",
    remoteLink: remoteLinkFor(f),
    muteSyncing: f.muteSyncing,
    inference: inferenceFor(f),
    activity: activityFor(f),
  };
}

function isClaudeWorking(f: CallFacts): boolean {
  const state = f.bridge?.stream === "open" ? f.bridge.state : null;
  return (
    state !== null &&
    state.session?.reachable === true &&
    state.agent.requests.length > 0 &&
    state.permission === null
  );
}

/**
 * Reads only the bridge's published `agent` state. Requests queue and only a turn's Stop answers
 * them, so the oldest in-flight request sets the line and later ones are counted. With nothing in
 * flight, a last request that ended `undelivered` or `unfinished` is kept as a warning until a
 * later request enters flight, and so is one the move from another session withdrew there
 * (`movedFrom`, named by that session); one the move left handed over there is a plain note that
 * it waits in that session. An answered end says nothing. While Claude holds a permission question
 * it is waiting, not working, so a request it has taken up leaves only the count of later ones.
 */
function requestDeliveryFor(f: CallFacts): CallView["requestDelivery"] {
  const state = f.bridge?.stream === "open" ? f.bridge.state : null;
  if (state === null) return null;
  const { requests, lastEnded, movedFrom } = state.agent;
  const shell = state.session?.agent === "shell";
  const oldest = requests[0];
  if (oldest === undefined) {
    if (lastEnded?.delivery === "undelivered") return { tone: "problem", text: shell ? "The last shell request was dropped" : "Claude did not receive the last request" };
    if (lastEnded?.delivery === "unfinished") return { tone: "problem", text: "The last request may not have finished" };
    if (movedFrom?.status === "withdrawn") return { tone: "problem", text: `Claude did not receive the last request in ${movedFrom.label}` };
    // Nothing went wrong: the request waits in the session the call moved from.
    if (movedFrom?.status === "handed-over") {
      return { tone: "pending", text: `Your last request is still with ${movedFrom.label}: Claude picks it up there after its current work` };
    }
    return null;
  }
  const later = requests.length - 1;
  const more = later > 0 ? ` · ${String(later)} more queued` : "";
  switch (oldest.delivery) {
    case "queued":
      return { tone: "pending", text: shell ? `Queueing your shell request${more}` : `Sending your request to Claude${more}` };
    case "delivered":
      return { tone: "pending", text: shell ? `Waiting to hand off your shell request${more}` : `Waiting for Claude to receive your request${more}` };
    case "taken-up":
      if (state.permission !== null && !shell) return later > 0 ? { tone: "pending", text: `${String(later)} more queued` } : null;
      return shell ? { tone: "pending", text: `Waiting for the shell reply${more}` }
        : { tone: "working", text: `Claude is working${more}` };
    default:
      // `answered`, `undelivered` and `unfinished` are terminal and never listed in `requests`.
      return null;
  }
}

function remoteLinkFor(f: CallFacts): CallView["remoteLink"] {
  // Only the local page mints links; the phone copy has no bridge to ask.
  if (f.mode === "remote" || f.bridge === null) return { canMint: false, hint: null };
  const call = f.bridge.state?.call;
  if (call !== undefined && call.phase !== "idle" && call.phase !== "awaiting-rejoin" && call.media === "phone") {
    return { canMint: false, hint: "The phone has the call." };
  }
  const callUp = f.voice !== "idle" || (call !== undefined && call.phase !== "idle" && call.phase !== "awaiting-rejoin");
  if (callUp) return { canMint: true, hint: "Opening the link moves this call to the phone." };
  return { canMint: true, hint: null };
}

/** Level (0..1 RMS-like) above which a stream counts as someone speaking. */
export const SPEAKING_LEVEL = 0.04;

/**
 * Who is audible, from the two streams' current levels. The model's output is checked first: its
 * audio leaks into the microphone despite echo cancellation, so a loud microphone while the
 * model talks is most likely the model itself.
 */
export function whoIsSpeaking(micLevel: number, outputLevel: number, muted: boolean): "user" | "assistant" | null {
  if (outputLevel >= SPEAKING_LEVEL) return "assistant";
  if (!muted && micLevel >= SPEAKING_LEVEL) return "user";
  return null;
}
