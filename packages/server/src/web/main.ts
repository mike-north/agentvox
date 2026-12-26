/**
 * Entry point of the companion page: the microphone and speaker for one voice call to a Claude
 * Code session. It wires the static markup in `public/index.html` to
 *
 *  - the {@link VoiceClient} for the microphone/WebRTC call and the live transcript,
 *  - an {@link AudioMeter} that drives the visualiser and judges who is speaking,
 *  - the page's one WebSocket to the bridge ({@link BridgeConnection}, local page only), which
 *    brings the bridge's state for the Call destination, pipeline and remote-link card, delivers
 *    events (captions, log lines, hang-ups from elsewhere), and carries the page's
 *    commands (start the call, mute, hang up, end the conversation, mint a link, raise a tab),
 *  - a {@link Transport} chosen at load time from the URL fragment.
 *
 * The page runs in one of two modes. Served by the local bridge it shows the bridge's state and
 * can mint remote links: opening the remote-link card mints one at once when none of this page's
 * own is pending, so its QR code shows without a second click ({@link RemoteLinkControl}). Opened
 * on a phone from a remote link (`body.mailbox`) it has no bridge to reach: it strips the link
 * from the address bar, starts on open when the minting action permits it, and during the call follows
 * the bridge's state and sends its call's commands through the transport's call connection over
 * the same mailbox (state unknown outside a call). The link is one-shot: once an attempt has gone
 * through the mailbox, the page says to ask for a fresh link.
 *
 * Mute lives on the page, which holds the microphone and is authoritative for it. On the laptop,
 * {@link MuteControl} acts on the mic at once in both directions, syncs the press to the bridge in
 * the background until it is recorded (the button shows a syncing cue meanwhile), never reverts
 * it, and applies a mute set from another surface that arrives in the bridge's state. A confirmed
 * mute received during media setup silences the captured track before the session starts. The phone does
 * the same over its call connection, where the sync lasts about one mailbox poll.
 *
 * Everything the page shows is derived by {@link deriveCallView} from one {@link CallFacts}
 * snapshot that this module keeps current; rendering never decides anything on its own. The
 * bridge's side of those facts is the domain {@link BridgeState}, on the laptop and the phone alike.
 *
 * The page's session decisions (start the call or defer to another tab that holds it, hand over
 * on a reload, close once the other tab's call ends, release a bridge-ended call's media, hang
 * up when the page is left) are made by {@link PageSession}; this module feeds it what happens
 * and carries out the effects it returns.
 */
import { optional } from "../util/optional.js";
import type { CallDropReason } from "@agtvox/contracts";
import { CALLER_META_NAME, ROUTES_META_NAME, START_ON_OPEN_META_NAME } from "../mailbox/link.js";
import type { MailboxState } from "../mailbox/call-objects.js";
import type { RejoinReason } from "../mailbox/rejoin-wire.js";
import { PhoneRejoin, PhoneRejoinEnded } from "./phone-rejoin.js";
import { RejoinStore } from "./rejoin-store.js";
import { userNameFromSearch } from "../core/user-name.js";
import { CallAudioDevices } from "./call-audio-devices.js";
import { AudioMeter, BAR_COUNT } from "./audio-meter.js";
import { RemoteLinkControl } from "./remote-link-control.js";
import { nextSeek } from "./seek.js";
import { WAVE_VERTICES, waveRingPath } from "./wave-ring.js";
import { deriveCallView, whoIsSpeaking, type CallFacts, type CallView, type NodeId } from "./call-view.js";
import { callDetails, nextInferenceClock, type InferenceClock } from "./call-details.js";
import { createElement, requireElement } from "./dom.js";
import { LaptopBusyError, LaptopStoppingError, LinkSpentError, LinkTakenError, PhoneStartFailedError, callConnection, spentLinkTransport } from "./mailbox-transport.js";
import { qrModules, qrPath } from "./qr.js";
import { TranscriptLog, type TranscriptChange, type TranscriptRole } from "./transcript.js";
import { peerTransitionReporter } from "./peer-report.js";
import { SURFACE_COMMANDS_PATH, pageSurface, resolveTransport, surfaceSocketUrl, type BridgeLink, type CallBridgeLink, type Transport } from "./transport.js";
import { BridgeConnection, type LinkState } from "./bridge-connection.js";
import { MicrophoneLossReport } from "./microphone-report.js";
import { MuteControl, muteSyncFailureKind } from "./mute-control.js";
import { VoiceClient, type VoiceState } from "./voice-client.js";
import { PageSession, type LocalCallPhase, type PageSessionEffect, type PageSessionInput } from "./page-session.js";
import type { BridgeState, CommandEnvelope, ReceivedCallEndedBy, ReceivedSurfaceEventBody } from "@agtvox/contracts";

// ---------- Elements ----------

const callView = requireElement("call", HTMLElement);
const viz = requireElement("viz", HTMLElement);
const barsEl = requireElement("bars", HTMLElement);
const waveRing = requireElement("ring-wave", SVGPathElement);
const wheelEl = requireElement("wheel", SVGSVGElement);
const reelEl = wheelEl.querySelector<SVGGElement>(".reel");
const startButton = requireElement("start", HTMLButtonElement);
const startLabel = requireElement("start-label", HTMLElement);
const callDestination = requireElement("call-destination", HTMLElement);
const startHint = requireElement("start-hint", HTMLElement);
const statusEl = requireElement("status", HTMLElement);
const statusText = requireElement("status-text", HTMLElement);
const requestStatus = requireElement("request-status", HTMLElement);
const microphoneAlert = requireElement("microphone-alert", HTMLElement);
const standbyStatus = requireElement("standby-status", HTMLElement);
const standbyNotDelivered = requireElement("standby-not-delivered", HTMLElement);
const standbySavings = requireElement("standby-savings", HTMLElement);
const sheet = requireElement("sheet", HTMLElement);
const transcriptList = requireElement("transcript", HTMLElement);
const forgetButton = requireElement("forget", HTMLButtonElement);
const pipeline = requireElement("pipeline", HTMLElement);
const nodeTip = requireElement("node-tip", HTMLElement);
const remoteToggle = requireElement("remote-toggle", HTMLButtonElement);
const transcriptToggle = requireElement("transcript-toggle", HTMLButtonElement);
const muteButton = requireElement("mute", HTMLButtonElement);
const muteLabel = requireElement("mute-label", HTMLElement);
const endButton = requireElement("end", HTMLButtonElement);
const remoteCard = requireElement("remote", HTMLElement);
const remoteNote = requireElement("remote-note", HTMLElement);
const remoteQr = requireElement("remote-qr", SVGSVGElement);
const remoteQrPath = remoteQr.querySelector("path");
const remoteCopyButton = requireElement("remote-copy", HTMLButtonElement);
const remoteNewButton = requireElement("remote-new", HTMLButtonElement);
const remoteBusy = requireElement("remote-busy", HTMLElement);
const notice = requireElement("notice", HTMLElement);
const noticeTitle = requireElement("notice-title", HTMLElement);
const noticeDetail = requireElement("notice-detail", HTMLElement);
const goToTabButton = requireElement("go-to-tab", HTMLButtonElement);
const remoteAudio = requireElement("remote-audio", HTMLAudioElement);
const detailsEl = requireElement("call-details", HTMLDetailsElement);
const detailsList = requireElement("call-details-list", HTMLElement);
/** Private hardware identity belongs only to this page and its current call media. */
const audioDevices = new CallAudioDevices(requireElement("audio-devices", HTMLElement), remoteAudio, navigator.mediaDevices);

const nodeButtons = new Map<NodeId, HTMLButtonElement>();
for (const el of pipeline.querySelectorAll<HTMLButtonElement>("button.node")) {
  nodeButtons.set(el.dataset["node"] as NodeId, el);
}
const linkEls = [...pipeline.querySelectorAll<HTMLElement>(".link")];
const barEls = Array.from({ length: BAR_COUNT }, () => createElement("span"));
barsEl.append(...barEls);

// ---------- Transport ----------

/** Marks the copy of the page uploaded for remote links; mirrors `scripts/build-remote.mjs`. */
const REMOTE_PAGE_META = 'meta[name="agentvox-page"][content="remote"]';
const servedAsRemotePage = document.querySelector(REMOTE_PAGE_META) !== null;
/** The page still reconnects in memory if browsers deny tab storage. */
function tabStorage(): Storage | null {
  try { return window.sessionStorage; } catch { return null; }
}
/** Routing and history use the signed page address without the invitation credential. */
const pageAddress = new URL(`${location.protocol}//${location.host}${location.pathname}${location.search}`);
/** The last signed page address allows route heartbeats to leave history alone. */
let signedPhoneAddress = pageAddress.href;
const phone = new PhoneRejoin(new RejoinStore(servedAsRemotePage ? tabStorage() : null, pageAddress), onPhonePublication, (page) => {
  if (page.origin !== pageAddress.origin || page.pathname !== pageAddress.pathname || page.hash !== "") return false;
  if (page.href !== signedPhoneAddress) {
    try {
      history.replaceState(null, "", page.href);
      signedPhoneAddress = page.href;
    } catch {
      // A restricted history context can still use the active phone channel.
    }
  }
  return true;
});
const reloadedPhone = servedAsRemotePage && location.hash === "" && phone.entry !== null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** Releases capture at the deadline even if a replacement peer is still negotiating. */
let rejoinDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
/** A bounded ending read belongs to the retry that scheduled it. */
let retryCheck: AbortController | null = null;
let retryIndex = 0;
let rejoinReason: RejoinReason = "reload";
const REJOIN_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000] as const;

/** Content of a sealed `<meta>` tag in a remote link's page copy, or null on any other page. */
function sealedMeta(name: string): string | null {
  return document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? null;
}

// Resolved first so a remote link's fragment (it carries the call's key) leaves the address bar
// and history before anything else runs. The page's `?user=` names the call's user; it stays in
// the address bar so a reload keeps it.
// The local page's bridge connection is made here and started once the page is wired up; its
// callbacks are declared further down.
const resolvedTransport = resolveTransport(
  location.hash,
  { routes: sealedMeta(ROUTES_META_NAME), caller: sealedMeta(CALLER_META_NAME) },
  userNameFromSearch(location.search),
  (surface) =>
    new BridgeConnection({
      url: `${surfaceSocketUrl(location)}?callDrop=1&rejoin=1&standby=1&phoneHandover=1`,
      surface,
      createSocket: (url) => new WebSocket(url),
      onState: (state, rev, run) => {
        onBridgeState(state, rev, run);
      },
      onEvent: (event) => {
        onBridgeEvent(event);
      },
      onLink: (link) => {
        onBridgeLink(link);
      },
    }),
  phone,
);
/**
 * The remote page loaded without a usable link: a reload after the fragment was stripped, or a
 * mangled link. It is not on the bridge's origin, so falling back to local mode would only send
 * requests to the storage host; the page instead shows that the link is spent and does nothing.
 */
const linkSpentOnLoad = servedAsRemotePage && resolvedTransport.mode === "local" && !reloadedPhone;
const reloadChannel = reloadedPhone ? phone.channel() : null;
const transport: Transport = reloadChannel !== null ? {
  ...spentLinkTransport(resolvedTransport.clientId),
  callBridge: (follower) => callConnection(Promise.resolve(reloadChannel), follower, undefined, phone),
} : linkSpentOnLoad ? spentLinkTransport(resolvedTransport.clientId) : resolvedTransport;
if (transport.mode === "mailbox") {
  history.replaceState(null, "", location.pathname + location.search);
  document.body.classList.add("mailbox");
}
/** The local page's connection to the bridge; null on a remote link's page. */
const bridge = linkSpentOnLoad ? null : transport.bridge;
const isLocal = bridge !== null;

// ---------- Facts ----------

/** {@link CallFacts} as this module edits it. */
type MutableFacts = { -readonly [K in keyof CallFacts]: CallFacts[K] };

const facts: MutableFacts = {
  mode: isLocal ? "local" : "remote",
  voice: "idle",
  microphone: "off",
  peer: "ok",
  muted: false,
  speaking: null,
  needsAudioTap: false,
  microphoneProblem: null,
  error: linkSpentOnLoad ? new LinkSpentError().message : null,
  bridge: isLocal ? { stream: "waiting", state: null } : null,
  page: "active",
  endedHow: null,
  endedDetail: null,
  linkSpent: linkSpentOnLoad,
  linkRefused: null,
  muteSyncing: false,
};

let view: CallView = deriveCallView(facts);
/** How long the call's voice model has been in its current inference state, for the details. */
let inferenceClock: InferenceClock | null = null;

function update(patch: Partial<CallFacts>): void {
  const lastState = facts.bridge?.state ?? null;
  Object.assign(facts, patch);
  view = deriveCallView(facts);
  // After a reconnect the link opens before the fresh state arrives, so for that moment the page
  // reads the old one. Only an arriving state, or this page's media changing, may start the clock;
  // otherwise the fresh state would pass for a change the page saw happen.
  const stateArrived = patch.bridge !== undefined && (facts.bridge?.state ?? null) !== lastState;
  if (view.inference === null || stateArrived || patch.voice !== undefined) {
    inferenceClock = nextInferenceClock(inferenceClock, view.inference, Date.now());
  }
  render();
}

// ---------- Rendering ----------

/**
 * Decides when this page mints a remote link and holds the one it minted (see
 * {@link RemoteLinkControl}). Declared before the first `render()` since rendering reads it.
 */
const remoteLinkControl = new RemoteLinkControl({
  // The link's call addresses the same person this page does.
  mint: async () => {
    if (bridge === null) return { ok: false, message: "No connection to your laptop." };
    return bridge.send("remoteLink.mint", optional({ user: transport.userName }, true));
  },
  canMint: () => bridge !== null && view.remoteLink.canMint,
  onChange: () => {
    render();
  },
  onFailure: (message) => {
    remoteNote.textContent = `New remote link failed: ${message}`;
  },
});

function render(): void {
  const screen = view.screen;
  const bridgeState = facts.bridge?.state ?? null;
  const onNotice = screen.kind === "ended" || screen.kind === "duplicate";
  callView.hidden = onNotice;
  notice.hidden = !onNotice;
  notice.classList.toggle("duplicate", screen.kind === "duplicate");
  if (screen.kind === "ended") {
    document.title = ENDED_TITLE;
    noticeTitle.textContent = screen.title;
    noticeDetail.textContent = screen.detail;
    goToTabButton.hidden = true;
  } else if (screen.kind === "duplicate") {
    document.title = DUPLICATE_TITLE;
    noticeTitle.textContent = "Another tab holds this call";
    noticeDetail.textContent = "Only one tab carries the audio.";
    goToTabButton.hidden = !screen.canRaise;
  } else {
    const callable = screen.kind === "start" && screen.label === "Start call" &&
      facts.bridge?.stream === "open" && bridgeState?.call.phase === "idle";
    document.title = bridgeState?.call.placement?.status === "waiting" && facts.bridge?.stream === "open"
      ? PLACEMENT_TITLE : callable ? CALLABLE_TITLE : PAGE_TITLE;
  }

  const starting = screen.kind === "start" && !phone.reconnecting;
  const waitingForPhone = isLocal && bridgeState?.call.phase === "awaiting-rejoin";
  startButton.hidden = !starting;
  // Only a snapshot can establish the destination of a local Call press.
  startButton.disabled = starting && screen.label === "Start call" && isLocal && bridgeState === null;
  callDestination.hidden = view.callDestination === null;
  callDestination.textContent = view.callDestination === null ? "" : `To ${view.callDestination}`;
  startHint.classList.remove("ring-expired");
  viz.hidden = starting;
  if (starting) {
    startButton.dataset["kind"] = screen.label === "Start call" ? "call" : "audio";
    startLabel.textContent = screen.label;
    startHint.hidden = screen.hint === null;
    startHint.textContent = screen.hint ?? "";
  } else {
    startHint.hidden = true;
  }
  // While the start button stands in for the visualiser its hint says what the status would.
  statusEl.hidden = !waitingForPhone && starting && screen.hint !== null;
  renderRing();

  viz.dataset["mode"] = view.visual;
  // A phone that lost its media still holds the last live state; it must not read as current.
  viz.dataset["inference"] = phone.reconnecting ? "none" : (view.inference ?? "none");
  viz.dataset["activity"] = phone.reconnecting ? "none" : (view.activity ?? "none");
  statusEl.dataset["tone"] = view.status.tone;
  const until = bridgeState?.call.rejoinUntil;
  statusText.textContent = phone.reconnecting ? "Reconnecting…" :
    waitingForPhone && until !== undefined
      ? `Phone disconnected, can rejoin until ${new Date(until).toLocaleTimeString()}.${bridgeState.call.rejoinLimited === true
        ? " Signing credentials shorten this window. Use long-lived credentials such as an IAM user key or Cloudflare R2." : ""}`
      : view.status.text;
  microphoneAlert.hidden = facts.microphoneProblem !== "lost";
  // The phone can lose its media before the bridge replaces the last live status.
  const standby = phone.reconnecting ? undefined : bridgeState?.call.standby;
  // While the main status line already says standby, or the user is speaking to end it, a paused
  // call's line adds something only for a waiting note.
  const pauseIsPlain = standby?.paused === true && (view.status.tone === "standby" || facts.speaking === "user");
  // A state from before the bridge was lost may be out of date: the model may have woken since.
  standbyStatus.hidden = standby === undefined || facts.bridge?.stream !== "open" || (pauseIsPlain && standby.waitingNotes === 0);
  standbyStatus.textContent = standby === undefined ? "" : standby.paused
    ? (standby.waitingNotes > 0 ? "Note waiting. Speak to resume." : "Standby. Speak to resume.")
    : standby.waitingNotes > 0 ? "Waiting for a note to be spoken."
      : standby.enabled ? "Standby on · pauses after 60 seconds of quiet" : "Standby off";
  const undelivered = standby?.undeliveredNotes ?? 0;
  standbyNotDelivered.hidden = undelivered === 0;
  standbyNotDelivered.textContent = undelivered === 0 ? "" : undelivered === 1
    ? "Couldn’t confirm a note was spoken."
    : `Couldn’t confirm ${String(undelivered)} notes were spoken.`;
  const savings = standby?.savings ?? null;
  standbySavings.hidden = savings === null;
  if (savings !== null) {
    const amount = savings.usd > 0 && savings.usd < 0.01 ? "less than $0.01" : `$${savings.usd.toFixed(2)}`;
    const minutes = (savings.milliseconds / 60_000).toFixed(1);
    standbySavings.textContent = savings.mode === "measured"
      ? `Saved ${amount} · ${minutes} min in standby`
      : `Standby could have saved ${amount} · ${minutes} min eligible`;
  }
  requestStatus.hidden = view.requestDelivery === null;
  if (view.requestDelivery !== null) {
    requestStatus.dataset["tone"] = view.requestDelivery.tone;
    requestStatus.textContent = view.requestDelivery.text;
  }

  for (const node of view.nodes) {
    const el = nodeButtons.get(node.id);
    if (el === undefined) continue;
    el.dataset["state"] = node.state;
    el.dataset["muted"] = String(node.muted);
    el.setAttribute("aria-label", node.description);
    if (tipFor === node.id) {
      nodeTip.textContent = node.description;
      placeTip(el);
    }
  }
  pipeline.dataset["healthy"] = String(view.healthy);
  wheelEl.dataset["reel"] = view.claudeWorking ? "turning" : "still";
  followReel(view.claudeWorking);
  view.links.forEach((state, i) => {
    const el = linkEls[i];
    if (el !== undefined) el.dataset["state"] = state;
  });

  muteButton.disabled = !view.canMute;
  muteButton.setAttribute("aria-pressed", String(facts.muted));
  muteLabel.textContent = facts.muted ? "Muted" : "Mute";
  muteButton.dataset["syncing"] = String(view.muteSyncing);
  endButton.disabled = !view.canEnd && !phone.reconnecting && !waitingForPhone;
  remoteNewButton.disabled = remoteLinkControl.minting || !view.remoteLink.canMint;
  remoteBusy.hidden = view.remoteLink.hint === null;
  remoteBusy.textContent = view.remoteLink.hint ?? "";
  if (view.visual === "quiet") restBars();
  renderDetails();
}

// ---------- Details ----------

/** Where the details toggle's open or closed state is kept between visits. */
const DETAILS_KEY = "agentvox.callDetails";
/** While open, the details refresh this often so the inference timer counts. */
const DETAILS_TICK_MS = 1000;
let detailsTimer: ReturnType<typeof setInterval> | null = null;

/** The rows now in the details list, so a tick changes only the values that differ. */
let detailRows: { readonly label: string; readonly value: HTMLElement }[] = [];

/**
 * Refreshes the details list, only while it is open: nobody reads a closed one. Rows stay in place
 * while their labels hold, so the timer does not drop a text selection or a reader's position.
 */
function renderDetails(): void {
  if (!detailsEl.open) return;
  const rows = callDetails(facts, inferenceClock, Date.now());
  if (rows.length !== detailRows.length || rows.some((row, i) => row.label !== detailRows[i]?.label)) {
    detailRows = rows.map((row) => ({ label: row.label, value: createElement("dd", undefined, row.value) }));
    detailsList.replaceChildren(...detailRows.flatMap((row) => [createElement("dt", undefined, row.label), row.value]));
    return;
  }
  rows.forEach((row, i) => {
    const el = detailRows[i]?.value;
    if (el !== undefined && el.textContent !== row.value) el.textContent = row.value;
  });
}

function followDetails(): void {
  if (detailsEl.open && detailsTimer === null) {
    detailsTimer = setInterval(renderDetails, DETAILS_TICK_MS);
  } else if (!detailsEl.open && detailsTimer !== null) {
    clearInterval(detailsTimer);
    detailsTimer = null;
  }
  renderDetails();
}

// Storage may be unavailable (a private window, a blocked origin); the toggle then just starts closed.
try {
  detailsEl.open = localStorage.getItem(DETAILS_KEY) === "open";
} catch {
  detailsEl.open = false;
}
detailsEl.addEventListener("toggle", () => {
  try {
    localStorage.setItem(DETAILS_KEY, detailsEl.open ? "open" : "closed");
  } catch {
    // Not remembered; the toggle still works for this visit.
  }
  followDetails();
});

/** Draws the resting row of dots. */
function restBars(): void {
  for (const bar of barEls) bar.style.height = "";
  drawWaveRing(null);
}

// ---------- Theme ----------

/** The themes the corner switch cycles through; "system" follows the OS setting. */
const THEMES = ["system", "light", "dark"] as const;
type Theme = (typeof THEMES)[number];
const THEME_KEY = "agentvox.theme";
const THEME_LABEL: Record<Theme, string> = { system: "Auto", light: "Light", dark: "Dark" };
const themeButton = requireElement("theme", HTMLButtonElement);
const themeLabel = requireElement("theme-label", HTMLElement);

/** The theme this viewer picked before, if storage allows reading it. */
function savedTheme(): Theme {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return THEMES.find((t) => t === value) ?? "system";
  } catch {
    return "system";
  }
}

function applyTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset["theme"];
  else document.documentElement.dataset["theme"] = theme;
  themeLabel.textContent = THEME_LABEL[theme];
  themeButton.setAttribute("aria-label", theme === "system" ? "Theme: follows the system" : `Theme: ${theme}`);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage can be blocked (private windows); the theme then lasts for this page only.
  }
}

let theme = savedTheme();
applyTheme(theme);
themeButton.addEventListener("click", () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length] ?? "system";
  applyTheme(theme);
});

// ---------- Reel ----------

/** Angle the reel last seeked to, in degrees; it rests there when Claude finishes. */
let reelAngle = 0;
let reelTimer: ReturnType<typeof setTimeout> | null = null;
const reelReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

/** Snaps the reel to its next seek position, then schedules the one after its hold. */
function seekReel(): void {
  const seek = nextSeek(reelAngle);
  reelAngle = seek.angle;
  if (reelEl !== null) {
    reelEl.style.transition = `transform ${String(seek.moveMs)}ms cubic-bezier(0.2, 0.9, 0.3, 1)`;
    reelEl.style.transform = `rotate(${seek.angle.toFixed(1)}deg)`;
  }
  reelTimer = setTimeout(seekReel, seek.moveMs + seek.holdMs);
}

/**
 * Seeks while Claude works and stops where it is when Claude finishes. With reduced motion the
 * reel never moves; its triangles turning red (in CSS) is then the only sign of work.
 */
function followReel(working: boolean): void {
  const moving = working && !reelReducedMotion.matches;
  if (moving && reelTimer === null) seekReel();
  else if (!moving && reelTimer !== null) {
    clearTimeout(reelTimer);
    reelTimer = null;
  }
}

// The setting can change while the page is open; the reel follows it at once.
reelReducedMotion.addEventListener("change", () => {
  followReel(view.claudeWorking);
});

// ---------- Visualiser loop ----------

const meter = new AudioMeter();
/** The largest waiting-note count already signaled in the current pause. */
let notifiedNotes = 0;

/** Only live media can play a waiting-note cue, including after a suspended audio context resumes. */
function waitingNotesInStandby(): number {
  const state = facts.bridge?.state;
  const ownsAudio = !phone.reconnecting && facts.voice === "live" &&
    state?.call.phase === "live" && state.call.media === (isLocal ? "laptop" : "phone");
  return ownsAudio && state.call.standby?.paused === true ? state.call.standby.waitingNotes : 0;
}

/** A repeated state update does not replay the cue for the same waiting notes. */
function followWaitingNotes(): void {
  const count = waitingNotesInStandby();
  if (count > notifiedNotes) {
    meter.cue("waiting-note", () => waitingNotesInStandby() >= count);
  }
  notifiedNotes = count;
}
/** How long a speaker stays "speaking" after their level drops, so the view does not flicker. */
const SPEAKING_HOLD_MS = 350;
let lastHeard: { who: "user" | "assistant"; at: number } | null = null;
let frame: number | null = null;

function tick(now: number): void {
  frame = null;
  if (facts.voice !== "live") return;
  const { mic, output } = meter.levels();
  const heard = whoIsSpeaking(mic, output, facts.muted);
  if (heard !== null) lastHeard = { who: heard, at: now };
  const speaking = lastHeard !== null && now - lastHeard.at < SPEAKING_HOLD_MS ? lastHeard.who : null;
  if (speaking !== facts.speaking) update({ speaking });

  const compact = document.body.classList.contains("sheet-open");
  viz.classList.toggle("compact", compact);
  if (compact) {
    // The compact layout has room for one row of bars, which carries whichever voice is heard.
    const maxHeight = 48;
    if (view.visual === "hearing") drawMicBars(maxHeight);
    else if (view.visual === "replying") {
      const middle = (BAR_COUNT - 1) / 2;
      barEls.forEach((bar, i) => {
        const envelope = 1 - Math.abs(i - middle) / middle;
        bar.style.height = `${String(Math.max(5, Math.round(output * envelope * maxHeight * 1.4)))}px`;
      });
    }
  } else {
    // Both voices share one frame: the microphone's bars run through the model's rings, each
    // drawn from its own level every frame, so neither replaces the other when the turn changes.
    drawMicBars(barsEl.clientHeight);
    drawWaveRing(view.visual === "replying" ? meter.outputWave() : null);
  }
  frame = requestAnimationFrame(tick);
}

/** Outer ring's resting radius in viewBox units (the box spans -50..50). */
const WAVE_RADIUS = 46;
/** How far the waveform may push the outer ring in or out, as a share of its radius. */
const WAVE_AMPLITUDE = 0.16;
const FLAT_WAVE = new Array<number>(WAVE_VERTICES).fill(0);

/** Bends the outer ring into `wave` (the model's voice), or rests it as a circle for null. */
function drawWaveRing(wave: readonly number[] | null): void {
  waveRing.setAttribute("d", waveRingPath(WAVE_RADIUS, wave ?? FLAT_WAVE, WAVE_AMPLITUDE));
}

drawWaveRing(null);

/** Sets the bars from the microphone's spectrum, scaled to `maxHeight` pixels. */
function drawMicBars(maxHeight: number): void {
  const bars = facts.muted ? [] : meter.micBars();
  barEls.forEach((bar, i) => {
    bar.style.height = `${String(Math.max(5, Math.round((bars[i] ?? 0) * maxHeight)))}px`;
  });
}

function startLoop(): void {
  frame ??= requestAnimationFrame(tick);
}

// ---------- Transcript ----------

const transcript = new TranscriptLog();
const ROLE_LABEL: Record<TranscriptRole, string> = { user: "You", assistant: "Voice" };

/**
 * Reflects a recorded transcript change in the list. A discarded fragment leaves the list alone.
 * The list follows the newest turn unless the user has scrolled up to read something earlier.
 */
function renderTranscriptChange(change: TranscriptChange | null): void {
  if (change === null) return;
  const nearBottom = transcriptList.scrollHeight - transcriptList.scrollTop - transcriptList.clientHeight < 40;
  transcriptList.querySelector(".empty")?.remove();
  const id = `turn-${String(change.turn.id)}`;
  let item = document.getElementById(id);
  if (item === null) {
    item = createElement("li", change.turn.role);
    item.id = id;
    item.append(createElement("span", "who", ROLE_LABEL[change.turn.role]), createElement("p", "text"));
    transcriptList.append(item);
    while (transcriptList.children.length > 200) transcriptList.firstElementChild?.remove();
  }
  const text = item.querySelector(".text");
  if (text) text.textContent = change.turn.text;
  if (nearBottom || change.created) transcriptList.scrollTop = transcriptList.scrollHeight;
}

transcriptToggle.addEventListener("click", () => {
  const open = sheet.hidden;
  sheet.hidden = !open;
  document.body.classList.toggle("sheet-open", open);
  transcriptToggle.setAttribute("aria-pressed", String(open));
  transcriptToggle.setAttribute("aria-label", open ? "Hide transcript" : "Show transcript");
  if (open) transcriptList.scrollTop = transcriptList.scrollHeight;
  if (view.visual !== "quiet") viz.classList.toggle("compact", open);
});

// ---------- Pipeline tooltips ----------

/** Which node's explanation is showing, if any. */
let tipFor: NodeId | null = null;
let tipTimer: ReturnType<typeof setTimeout> | null = null;
/** Press-and-hold before a touch shows the explanation. */
const LONG_PRESS_MS = 450;
/** How long a tooltip opened by touch stays up. */
const TOUCH_TIP_MS = 2500;

function showTip(id: NodeId): void {
  const el = nodeButtons.get(id);
  const node = view.nodes.find((n) => n.id === id);
  if (el === undefined || node === undefined) return;
  tipFor = id;
  nodeTip.textContent = node.description;
  nodeTip.hidden = false;
  placeTip(el);
}

/** Margin kept between the tooltip and the viewport edges. */
const TIP_EDGE_PX = 16;

/**
 * Centres the tooltip over its node, then slides it back inside the viewport when the node is
 * near an edge; the arrow keeps pointing at the node either way.
 */
function placeTip(el: HTMLElement): void {
  const centre = el.offsetLeft + el.offsetWidth / 2;
  const width = nodeTip.offsetWidth;
  const pipelineLeft = pipeline.getBoundingClientRect().left;
  const minLeft = TIP_EDGE_PX - pipelineLeft;
  const maxLeft = document.documentElement.clientWidth - TIP_EDGE_PX - pipelineLeft - width;
  const left = Math.min(Math.max(centre - width / 2, minLeft), maxLeft);
  nodeTip.style.setProperty("--tip-left", `${String(left)}px`);
  nodeTip.style.setProperty("--arrow-x", `${String(centre - left)}px`);
}

function hideTip(): void {
  if (tipTimer !== null) clearTimeout(tipTimer);
  tipTimer = null;
  tipFor = null;
  nodeTip.hidden = true;
}

for (const [id, el] of nodeButtons) {
  el.addEventListener("pointerenter", (e) => {
    if (e.pointerType === "mouse") showTip(id);
  });
  el.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "mouse") hideTip();
  });
  el.addEventListener("focus", () => {
    showTip(id);
  });
  el.addEventListener("blur", hideTip);
  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    if (tipTimer !== null) clearTimeout(tipTimer);
    tipTimer = setTimeout(() => {
      showTip(id);
      tipTimer = setTimeout(hideTip, TOUCH_TIP_MS);
    }, LONG_PRESS_MS);
  });
  el.addEventListener("pointerup", (e) => {
    // A short tap that never reached the long-press shows nothing.
    if (e.pointerType !== "mouse" && tipFor !== id && tipTimer !== null) {
      clearTimeout(tipTimer);
      tipTimer = null;
    }
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
  });
}

// ---------- Mute ----------

/**
 * The page's mute for the call it holds (see `mute-control.ts`): one per call, made when the call
 * goes live. Null outside a live call.
 */
let muteControl: MuteControl | null = null;

/**
 * The latest bridge-confirmed mute for this media attempt. A new attempt clears it before opening
 * its state link, so a previous call can never seed the new call's microphone.
 */
let latestAttemptMute: { readonly muted: boolean; readonly rev: number } | null = null;

/** A mute control for a call on `link`: the mic is this page's, the bridge only records it. */
function newMuteControl(link: BridgeLink): MuteControl {
  return new MuteControl({
    applyToMic: (muted) => {
      voice.setMuted(muted);
    },
    sendCommand: async (muted) => {
      const outcome = await link.send("call.setMuted", { muted });
      // The control handles this answer after it returns; read its view once that has happened.
      setTimeout(followMuteControl, 0);
      if (outcome.ok) return { ok: true, rev: outcome.rev };
      return { ok: false, kind: muteSyncFailureKind(outcome.reason) };
    },
  });
}

// ---------- A lost microphone ----------

/**
 * Tells the bridge when the live call's microphone is lost or back (see `microphone-report.ts`):
 * one per call, made when the call goes live from the problem already known. Null outside a live call.
 */
let microphoneReport: MicrophoneLossReport | null = null;

/** A microphone report for a call on `link`, starting from the problem the page already shows. */
function newMicrophoneReport(link: BridgeLink): MicrophoneLossReport {
  const report = new MicrophoneLossReport({
    send: async (lost) => {
      const outcome = await link.send("call.reportMicrophone", { lost });
      return outcome.ok ? { ok: true } : { ok: false, reason: outcome.reason };
    },
  });
  report.observe(facts.microphoneProblem);
  return report;
}

/** Shows the syncing cue exactly while the mute control has a press the bridge has not recorded. */
function followMuteControl(): void {
  const syncing = muteControl?.view().syncing ?? false;
  if (syncing !== facts.muteSyncing) update({ muteSyncing: syncing });
}

/** Applies confirmed mute to capture during setup and through the mute control once live. */
function onConfirmedMute(muted: boolean, rev: number): void {
  latestAttemptMute = { muted, rev };
  if (facts.voice === "connecting") voice.setMuted(muted);
  if (facts.voice !== "live" || muteControl === null) return;
  muteControl.onConfirmedState(muted, rev);
  followMuteControl();
}

// ---------- The bridge (local page) ----------

/** The run that supplied the binding currently shown by the local page. */
let localBridgeRun: string | null = null;

function onBridgeState(state: BridgeState, rev: number, run: string): void {
  if (!pageSession.acceptsState(run, rev)) return;
  if (state.call.phase === "awaiting-rejoin" && (facts.endedHow === "moved" || facts.page === "duplicate")) {
    update({ page: "active", endedHow: null, endedDetail: null });
  } else if (facts.endedHow === "moved") return;
  localBridgeRun = run;
  // A browser may leave a manually opened tab in place after window.close(). A new placement
  // makes that tab useful again, while a repeated snapshot of the old call leaves its notice up.
  const placement = state.call.placement;
  const newCall = facts.page === "ended" && placement?.status === "waiting" &&
    placement.id !== facts.bridge?.state?.call.placement?.id;
  update({ bridge: { stream: facts.bridge?.stream ?? "open", state },
    ...(newCall ? { page: "active", endedHow: null, endedDetail: null } : {}) });
  followWaitingNotes();
  renderRemoteLink(state);
  onConfirmedMute(state.muted, rev);
  decide({ type: "state", run, rev, state });
}

/** The link to the bridge as the bridge node shows it; reconnecting reads as unreachable. */
function onBridgeLink(link: LinkState): void {
  if (facts.bridge === null) return;
  update({ bridge: { ...facts.bridge, stream: link === "connecting" ? "waiting" : link } });
}

function onBridgeEvent(event: ReceivedSurfaceEventBody): void {
  switch (event.kind) {
    case "caption":
      // While this page holds the call it already receives timed fragments over the data
      // channel. Bridge captions are for watchers and may arrive after this tab's media closes.
      // A call this tab carried that has not been confirmed over yet is still this tab's own.
      if (facts.voice === "idle" && facts.page !== "ended" && !pageSession.awaitingLocalEnding) {
        renderTranscriptChange(transcript.addText(event.role, event.text));
      }
      break;
    case "log":
      if (event.level !== "info") console.warn(event.message);
      break;
    case "call.ended":
      if (facts.endedHow !== "moved") decide({ type: "call-ended", by: event.by });
      break;
  }
}

// ---------- Remote link (local page) ----------

/** The link the QR code currently shows, so a state with the same link does not redraw it. */
let qrLink: string | null = null;

function renderRemoteQr(link: string | null): void {
  remoteQr.toggleAttribute("hidden", link === null);
  if (link === qrLink) return;
  qrLink = link;
  if (link === null) {
    remoteQrPath?.setAttribute("d", "");
    return;
  }
  const modules = qrModules(link);
  remoteQr.setAttribute("viewBox", `0 0 ${String(modules.size)} ${String(modules.size)}`);
  remoteQrPath?.setAttribute("d", qrPath(modules));
}

/** The remote-link card and its toggle exist only when the bridge has remote links configured. */
function renderRemoteLink(state: BridgeState): void {
  const available = state.features.remoteLinks;
  remoteToggle.hidden = !available;
  if (!available) {
    remoteCard.hidden = true;
    remoteToggle.setAttribute("aria-expanded", "false");
    return;
  }
  const pending = state.remoteLink ?? null;
  // Used, expired or replaced: this page's link is no longer the one waiting. (The bridge
  // publishes a mint's state before it acks, so a fresh link is already pending when its ack lands.)
  remoteLinkControl.observePending(pending?.id ?? null);
  const shown = pending !== null ? remoteLinkControl.link : null;
  if (shown !== null) {
    remoteNote.textContent = `Remote link ready until ${new Date(shown.expiresAt).toLocaleTimeString()}. Open it on the phone to connect.`;
  } else if (pending !== null) {
    remoteNote.textContent = "A remote link made before this page loaded is waiting, but only the page that made it can show it. New link replaces it.";
  } else {
    const phoneHasCall = state.call.phase !== "idle" && state.call.media === "phone";
    remoteNote.textContent = phoneHasCall ? "The phone has joined." : "No remote link yet.";
  }
  // Shown as a code to scan (and copyable), never as a link to follow: opening it here would start
  // a call through the mailbox from this browser and use up the one-shot link.
  renderRemoteQr(shown?.link ?? null);
  remoteCopyButton.disabled = shown === null;
}

remoteToggle.addEventListener("click", () => {
  const open = remoteCard.hidden;
  remoteCard.hidden = !open;
  remoteToggle.setAttribute("aria-expanded", String(open));
  // Opening the card assumes a link is wanted; closing it leaves the link alone.
  if (open) void mintAndShow(remoteLinkControl.ensureLink());
});

/** Waits for a mint to settle, then draws the link it produced (a failure leaves its note). */
async function mintAndShow(mint: Promise<void>): Promise<void> {
  await mint;
  const state = facts.bridge?.state;
  if (remoteLinkControl.link !== null && state !== null && state !== undefined) renderRemoteLink(state);
}

remoteCopyButton.addEventListener("click", () => {
  const link = qrLink;
  if (link === null) return;
  navigator.clipboard.writeText(link).then(
    () => {
      remoteCopyButton.textContent = "Copied";
      setTimeout(() => {
        remoteCopyButton.textContent = "Copy link";
      }, 1500);
    },
    (err: unknown) => {
      console.warn("Copying the remote link failed", err);
    },
  );
});

remoteNewButton.addEventListener("click", () => {
  void mintAndShow(remoteLinkControl.replaceLink());
});

// ---------- Page lifecycle: ended, duplicate ----------

/**
 * Keeps an unexpected end of this page's call on screen so the user can learn what happened. The
 * laptop page stays active and offers Start call in place (see `screenFor`); it does not close.
 */
function showDrop(reason: CallDropReason): void {
  update({ dropped: reason, awaitingEnding: false });
}

/**
 * An ordinary ending closes the tab when supported by the browser. A move keeps the tab open
 * so the user can see where the call went.
 * A confirmed ordinary end supersedes a provisional media-loss notice; genuine drops keep
 * their own notice and do not take this close path.
 */
function closeTab(detail: string, how: "ended" | "moved" = "ended"): void {
  stopPhoneRejoin();
  decide({ type: "confirmed-ending" });
  delete facts.dropped;
  update({ page: "ended", endedHow: how, endedDetail: detail, awaitingEnding: false });
  if (how === "ended") window.close();
}

/**
 * The bridge says the call ended and why: drop the call and close, naming only who it knows
 * did it. The bridge's own causes and an `unrecognised` origin (one a newer bridge named) get the
 * generic wording, never another party's.
 */
function endedBy(by: ReceivedCallEndedBy): void {
  switch (by) {
    case "moved-to-phone":
      movedToPhone();
      break;
    case "agent":
      endedByAgent();
      break;
    case "terminal":
      endedByDetail("Disconnected from the terminal. You can close this tab.");
      break;
    case "page":
      endedByDetail("You ended the call. You can close this tab.");
      break;
    case "phone":
      endedByDetail("The call was ended from your phone. You can close this tab.");
      break;
    case "page-lost":
    case "phone-link-failed":
    case "phone-rejoin-expired":
    case "ended-from-laptop":
    case "unrecognised":
      endedByDetail("You can close this tab.");
      break;
  }
}

/** Drops the call and closes with `detail` under the "Call ended" title. */
function endedByDetail(detail: string): void {
  voice.end();
  closeTab(detail);
}

/** The voice agent hung up because the user asked it to: drop the call and close. */
function endedByAgent(): void {
  voice.end();
  closeTab("Claude hung up. You can close this tab.");
}

/** Confirms where the call went after releasing the laptop microphone. */
function movedToPhone(): void {
  closeTab("You can close this tab.", "moved");
  voice.release();
}

/** The bridge ended this page's call by restarting under it: drop the call and close. */
function endedByBridgeRestart(): void {
  voice.end();
  closeTab("Agent Vox restarted on your laptop, so this call ended. You can close this tab.");
}

/** The page's normal title: the product name, as in `index.html`. */
const PAGE_TITLE = "Agent Vox";
/** Title that marks a duplicate tab, so the bridge's focus request skips it. */
const DUPLICATE_TITLE = "Agent Vox · see other tab";
/** Title that marks a tab showing a final call notice, so focus requests skip it. */
const ENDED_TITLE = "Agent Vox · call ended";
/** Title that confirms the connected tab offers Call and can be raised by idle Ready. */
const CALLABLE_TITLE = "Agent Vox · ready to call";
/** A connected tab has read the placement and can render its pickup state. */
const PLACEMENT_TITLE = "Agent Vox · incoming call";

/**
 * Shows that another tab already holds the call (see {@link PageSession}). This tab must not
 * start a second call; it only offers to raise the live tab (local pages only, where the bridge
 * can ask the browser).
 */
function enterDuplicate(): void {
  update({ page: "duplicate" });
}

function leaveDuplicate(): void {
  update({ page: "active" });
}

/**
 * Posts the owner-scoped hang-up while the surface socket is reconnecting or the page is
 * leaving. Keepalive lets the request outlive the page.
 */
function postHangUp(): Promise<Response> {
  const command: CommandEnvelope = { type: "command", id: crypto.randomUUID(), name: "call.hangUp", args: {} };
  return fetch(SURFACE_COMMANDS_PATH, {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ surface: pageSurface(transport.clientId), command }),
  });
}

function sendHangUp(): void {
  if (bridge !== null) void postHangUp().catch(() => undefined);
}

// ---------- Session decisions ----------

const pageSession = new PageSession({ now: () => Date.now() });

/** Captures the displayed binding before microphone permission and SDP preparation can yield. */
function startCall(expectedPlacement?: string): void {
  if (transport.mode !== "local") {
    void voice.start();
    return;
  }
  const state = facts.bridge?.state ?? null;
  if (state === null) return;
  const placement = state.call.placement;
  const waiting = placement?.status === "waiting" ? placement : undefined;
  if (expectedPlacement !== undefined && waiting?.id !== expectedPlacement) return;
  if (waiting !== undefined && ringSeconds(waiting) === 0) return;
  expiredRing = null;
  void voice.start({
    run: localBridgeRun,
    bindingGeneration: state.session?.bindingGeneration ?? null,
    ...(waiting === undefined ? {} : { ring: waiting.id }),
  });
}

/** Feeds one input to {@link PageSession} and carries out its effects, in order. */
function decide(input: PageSessionInput): void {
  for (const effect of pageSession.handle(input)) carryOut(effect);
}

function carryOut(effect: PageSessionEffect): void {
  switch (effect.kind) {
    case "start-phone-call":
      void voice.start();
      break;
    case "start-placed-call":
      startCall(effect.id);
      break;
    case "show-duplicate":
      enterDuplicate();
      break;
    case "leave-duplicate":
      leaveDuplicate();
      break;
    case "close-tab":
      closeTab(effect.message);
      break;
    case "end-local-call":
      if (effect.why === "moved-to-phone") {
        movedToPhone();
      } else endedByBridgeRestart();
      break;
    case "end-call":
      voice.end();
      break;
    case "call-ended":
      endedBy(effect.by);
      break;
    case "release-call":
      if (effect.dropped !== null) showDrop(effect.dropped);
      voice.release();
      break;
    case "finish-call":
      finishPhoneCall(effect.fallback);
      break;
    case "clear-call-drop":
      if (facts.dropped !== undefined) {
        delete facts.dropped;
        update({ page: "active", endedHow: null, endedDetail: null });
      }
      break;
    case "send-hang-up":
      sendHangUp();
      break;
  }
}

/** This page's own call as {@link PageSession} tracks it; a call being torn down is still up. */
function localCallPhase(state: VoiceState): LocalCallPhase {
  return state === "closing" ? "live" : state;
}

goToTabButton.addEventListener("click", () => {
  if (bridge === null) return;
  void bridge.send("page.focus", {}).then((outcome) => {
    if (!outcome.ok) noticeDetail.textContent = `Go to that tab failed: ${outcome.message}`;
    else if (!outcome.result.focused) noticeDetail.textContent = "Couldn't find the tab holding the call in a browser.";
  });
});

// ---------- Voice ----------

/**
 * Whether this remote page has already put an attempt through the mailbox. The link carries one
 * offer, so after that attempt settles there is nothing left to call. An attempt that failed
 * before reaching the exchange (the microphone was refused, or the browser wanted a gesture
 * first) does not count, so one tap can still start the call.
 */
let mailboxAttempted = false;

/** Cancels replacement attempts and releases tab credentials on a terminal disposition. */
function stopPhoneRejoin(): void {
  void phone.noteEnded(facts.muted);
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  if (rejoinDeadlineTimer !== null) clearTimeout(rejoinDeadlineTimer);
  rejoinDeadlineTimer = null;
  retryCheck?.abort();
  retryCheck = null;
  phone.reconnecting = false;
  phone.clear();
}

function endPhoneRejoin(detail: string): void {
  stopPhoneRejoin();
  update({ page: "ended", endedHow: "ended", endedDetail: detail, awaitingEnding: false });
  voice.release();
  callLink?.stop();
  callLink = null;
}

/** The media teardown is local and silent; the sealed mailbox keeps following the call. */
function beginPhoneRejoin(reason: RejoinReason): boolean {
  const entry = phone.entry;
  if (entry === null || entry.windowMs === 0 || facts.page === "ended") return false;
  if (phone.reconnecting) return true;
  phone.reconnecting = true;
  rejoinReason = reason;
  retryIndex = 0;
  followRejoinDeadline();
  update({ error: null });
  voice.suspend();
  followCallBridge("connecting");
  return true;
}

/** Status can shorten the local deadline after the phone first notices the outage. */
function followRejoinDeadline(): void {
  if (rejoinDeadlineTimer !== null) clearTimeout(rejoinDeadlineTimer);
  const entry = phone.entry;
  if (entry === null) return;
  rejoinDeadlineTimer = setTimeout(() => {
    endPhoneRejoin(`The call ended: you were disconnected for longer than the available rejoin window (up to ${String(entry.windowMs / 60_000)} minutes).`);
  }, Math.max(0, entry.rejoinUntil - Date.now()));
}

function queuePhoneRejoin(waitMs: number): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryCheck?.abort();
  const entry = phone.entry;
  if (!phone.reconnecting || entry === null) return;
  const delay = Math.max(0, Math.min(waitMs, entry.rejoinUntil - Date.now()));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const check = new AbortController();
    retryCheck = check;
    void phone.finalDisposition(check.signal).then((ending) => {
      if (check.signal.aborted || !phone.reconnecting) return;
      retryCheck = null;
      if (ending !== null) {
        endPhoneRejoin(ending);
      } else if (Date.now() < (phone.entry?.rejoinUntil ?? 0)) {
        void voice.start(undefined, true);
      }
    });
  }, delay);
}

function onPhonePublication(status: MailboxState): void {
  if (!phone.entry?.windowMs) return;
  const ending = phone.ending(status);
  if (ending !== null) {
    endPhoneRejoin(ending);
    return;
  }
  if (phone.reconnecting) followRejoinDeadline();
  if (phone.reconnecting && status.state.call.phase === "live" && status.rejoinAttempt === phone.entry.attempt) {
    voice.setMuted(status.state.muted);
  }
  if (status.state.call.phase === "awaiting-rejoin") beginPhoneRejoin("status-awaiting-rejoin");
}

/** Error for a used-up link; keeps the attempt's own error when it already says what to do. */
function spentError(): string {
  const spent = new LinkSpentError().message;
  const error = facts.error;
  if (error === null || error === spent) return spent;
  // Expired and unreadable-answer errors already ask for a fresh link; the rest need the hint.
  return /fresh (one|link)/.test(error) ? error : `${error} ${spent}`;
}

/** The phone call's follower, retained through media and any bounded final-state read. */
let callLink: CallBridgeLink | null = null;
/** The call's media is already off; only a bounded final-state read still owns this follower. */
let finishingCallLink: CallBridgeLink | null = null;

/** Reconciles tentative media loss without keeping its microphone alive or polling indefinitely. */
function finishPhoneCall(fallback: CallDropReason): void {
  const link = callLink;
  if (link === null) {
    decide({ type: "final-call-state", state: null, fallback });
    return;
  }
  finishingCallLink = link;
  update({ page: "ended", endedHow: "ended", endedDetail: "Checking why the call ended." });
  void link.finish().catch(() => null).then((state) => {
    // A newer explicit attempt or a detached page no longer belongs to this call's final read.
    if (callLink !== link || finishingCallLink !== link) return;
    callLink = null;
    finishingCallLink = null;
    link.stop();
    update({ bridge: null });
    decide({ type: "final-call-state", state, fallback });
  });
}

/**
 * Follows a phone call while media is up, then only for a bounded final read if its media loss
 * might have raced an intentional ending. After reconciliation the nodes go back to unknown.
 */
function followCallBridge(state: VoiceState): void {
  const connect = transport.callBridge;
  if (connect === null) return;
  if (state === "connecting" && finishingCallLink !== null) {
    const previous = finishingCallLink;
    callLink = null;
    finishingCallLink = null;
    previous.stop();
  }
  if (state === "idle") {
    if (callLink !== null && finishingCallLink === callLink) return;
    callLink?.stop();
    callLink = null;
    if (facts.bridge !== null) update({ bridge: null });
    return;
  }
  if (callLink !== null) return;
  const link = connect({
    onState: (bridgeState, rev, run) => {
      if (callLink !== link || !pageSession.acceptsState(run, rev)) return;
      update({ bridge: { stream: facts.bridge?.stream ?? "open", state: bridgeState } });
      followWaitingNotes();
      onConfirmedMute(bridgeState.muted, rev);
      decide({ type: "state", run, rev, state: bridgeState });
    },
    onLink: (linkState) => {
      if (callLink !== link) return;
      update({ bridge: { state: facts.bridge?.state ?? null, stream: linkState === "connecting" ? "waiting" : linkState } });
    },
  });
  callLink = link;
  link.start();
}

function onVoiceState(state: VoiceState): void {
  if (phone.reconnecting) {
    if (state === "live") {
      if (rejoinDeadlineTimer !== null) clearTimeout(rejoinDeadlineTimer);
      rejoinDeadlineTimer = null;
      phone.reconnecting = false;
    } else {
      audioDevices.setActive(false);
      muteControl?.reset();
      muteControl = null;
      microphoneReport?.stop();
      microphoneReport = null;
      if (state === "idle") {
        const index = retryIndex++;
        queuePhoneRejoin(index === 0 ? 0 : REJOIN_BACKOFF_MS[Math.min(index - 1, REJOIN_BACKOFF_MS.length - 1)] ?? 15_000);
      }
      update({ voice: state, speaking: null, muteSyncing: false });
      return;
    }
  } else if (state === "idle" && mailboxAttempted) {
    stopPhoneRejoin();
  }
  audioDevices.setActive(state === "live" || state === "closing");
  if (state === "connecting") latestAttemptMute = null;
  decide({ type: "local-call", phase: localCallPhase(state) });
  followCallBridge(state);
  const wasOnCall = facts.voice === "live" || facts.voice === "closing";
  // An idle cleanup also completes Forget when the user pressed it between calls.
  if (state === "idle") transcript.endSession();
  const patch: Partial<MutableFacts> = { voice: state, awaitingEnding: pageSession.awaitingLocalEnding };
  if (state === "connecting") {
    delete facts.dropped;
    patch.page = "active";
    patch.endedHow = null;
    patch.endedDetail = null;
    patch.error = null;
  }
  if (state !== "live" && muteControl !== null) {
    // The call ended or is going: stop syncing its mute; the next call gets a fresh control.
    muteControl.reset();
    muteControl = null;
    patch.muteSyncing = false;
  }
  if (state !== "live") {
    microphoneReport?.stop();
    microphoneReport = null;
  }
  const commands = bridge ?? callLink;
  if (state === "live" && commands !== null && muteControl === null) {
    muteControl = newMuteControl(commands);
    if (latestAttemptMute !== null) {
      muteControl.onConfirmedState(latestAttemptMute.muted, latestAttemptMute.rev);
      followMuteControl();
    }
  }
  if (state === "live" && commands !== null) microphoneReport ??= newMicrophoneReport(commands);
  if (state !== "live") patch.speaking = null;
  if (state === "idle" && mailboxAttempted) {
    patch.linkSpent = true;
    patch.error = spentError();
  }
  update(patch);
  followWaitingNotes();
  if (state === "live") startLoop();
  // The call this tab carried is over (hung up here, by the far end, or dropped): close it. A
  // failure while connecting is not a finished call, so the page stays for its error.
  if (wasOnCall && state === "idle" && !pageSession.awaitingLocalEnding && facts.page === "active" && facts.dropped === undefined) {
    closeTab("You can close this tab.");
  }
}

const reportPeer = peerTransitionReporter(bridge);
const voice = new VoiceClient(
  remoteAudio,
  {
    onState: onVoiceState,
    onReconnect: (reason) => beginPhoneRejoin(document.hidden ? "hidden" : reason),
    onDropped: (reason) => {
      decide({ type: "media-dropped", reason });
      if (isLocal) showDrop(reason);
    },
    onTranscript: (role, delta, startMs, endMs) => {
      renderTranscriptChange(transcript.addDelta(role, delta, startMs, endMs));
    },
    onMuteChanged: (muted) => {
      update({ muted });
    },
    // Mailbox failures (expired link, no answer, busy laptop) arrive here already in the spec's
    // wording, as the error's message.
    onError: (message, cause) => {
      if (phone.reconnecting) {
        if (cause instanceof PhoneRejoinEnded) queueMicrotask(() => { endPhoneRejoin(message); });
        return;
      }
      if (cause instanceof PhoneStartFailedError && callLink !== null) void callLink.send("call.hangUp", {});
      console.warn(message);
      update({ error: message });
    },
    onMicrophone: (microphone) => {
      update({ microphone });
    },
    onMicrophoneProblem: (microphoneProblem) => {
      const newlyLost = microphoneProblem === "lost" && facts.microphoneProblem !== "lost";
      update({ microphoneProblem });
      if (newlyLost) meter.cue("microphone-lost", () => facts.microphoneProblem === "lost");
      microphoneReport?.observe(microphoneProblem);
    },
    onPeer: (peer) => {
      update({ peer });
    },
    // Diagnostic only: it changes no page or bridge state, and a failed report is not worth a retry.
    onPeerTransition: (states) => {
      reportPeer(states);
      phone.record("peer", states.connection);
      phone.record("ice", states.ice);
    },
    onStreams: (microphone, output) => {
      meter.attach(microphone, output);
      audioDevices.attach(microphone);
    },
    onAudioBlocked: (needsAudioTap) => {
      update({ needsAudioTap });
    },
  },
  async (sdp, clientId, signal, selection) => {
    if (phone.reconnecting) return phone.exchange(sdp, rejoinReason, signal);
    if (transport.mode === "mailbox") mailboxAttempted = true;
    if (selection !== undefined && selection.run !== localBridgeRun) {
      throw new Error("The bridge restarted. Press Call again.");
    }
    try {
      const answer = await transport.exchange(sdp, clientId, signal, selection);
      if (transport.mode === "local" && !signal.aborted) {
        decide({ type: "local-start-acknowledged", state: facts.bridge?.state ?? null });
      }
      return answer;
    } catch (err) {
      if (err instanceof LaptopBusyError) update({ linkRefused: "busy" });
      if (err instanceof LaptopStoppingError) update({ linkRefused: "stopping" });
      if (err instanceof PhoneStartFailedError) update({ linkRefused: "start-failed" });
      if (err instanceof LinkTakenError) update({ linkRefused: "taken" });
      throw err;
    }
  },
  transport.clientId,
);

/** A ring's expired screen survives the removal of its bridge notice. */
let expiredRing: BridgeState["call"]["placement"] = null;

/** The current ring a Call press can answer, or the expired invitation this page still shows. */
function visibleRing(): BridgeState["call"]["placement"] {
  return isLocal ? facts.bridge?.state?.call.placement ?? expiredRing : null;
}

/** A local deadline keeps the button safe even while a bridge update is in transit. */
function ringSeconds(ring: NonNullable<ReturnType<typeof visibleRing>>): number {
  return ring.status === "lapsed" ? 0 : Math.max(0, Math.ceil(((ring.expiresAt ?? 0) - Date.now()) / 1000));
}

/** Draw the pickup deadline using the existing start control and call notice. */
function renderRing(): void {
  const ring = visibleRing();
  const seconds = ring === null ? null : ringSeconds(ring);
  if (view.screen.kind !== "start" || seconds === null) return;
  startButton.disabled ||= seconds === 0 && ring?.status === "waiting";
  startHint.classList.toggle("ring-expired", seconds === 0);
  startHint.hidden = false;
  statusEl.hidden = true;
  if (seconds === 0) {
    if (ring !== null) expiredRing = { id: ring.id, status: "lapsed" };
    startHint.textContent = "Ring expired. You can start a new call.";
  } else {
    expiredRing = null;
    const session = ring?.sessionLabel ?? facts.bridge?.state?.session?.label;
    const destination = session === undefined ? "Ringing" : `Ringing from ${session}`;
    startHint.textContent = ring?.startOnArrival === true ? "Starting call…"
      : `${destination} · pick up within ${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;
  }
}

startButton.addEventListener("click", (event) => {
  if (!event.isTrusted) return;
  meter.resume();
  if (facts.needsAudioTap) {
    voice.resumeAudio();
    return;
  }
  startCall();
});
endButton.addEventListener("click", () => {
  if (bridge !== null) {
    const finish = voice.stopCaptureForHangUp();
    const fallback = setTimeout(finish, 1000);
    // The owner-scoped command cancels a takeover before the provider closes.
    const command = bridge.canSend
      ? bridge.send("call.hangUp", {}).then((outcome) => {
        if (!outcome.ok && facts.page === "active") update({ error: outcome.message });
      })
      : postHangUp().then(() => undefined);
    void command.then(() => {
      clearTimeout(fallback);
      finish();
    }, () => undefined);
    if (voice.state === "connecting") finish();
    return;
  }
  if (phone.reconnecting) {
    endPhoneRejoin("You ended the call.");
    return;
  }
  // A continuation-capable phone retires its tab credential as soon as the user ends the call.
  if (phone.entry?.windowMs) stopPhoneRejoin();
  else if (callLink !== null) void callLink.send("call.hangUp", {});
  voice.end();
});
muteButton.addEventListener("click", () => {
  if (facts.voice !== "live") return;
  if (muteControl === null) return;
  muteControl.press();
  followMuteControl();
});
// The audio context starts suspended until a gesture; any tap on the page counts.
document.addEventListener("pointerdown", () => {
  meter.resume();
});

forgetButton.hidden = !isLocal;
/** How long Forget waits for the bridge before clearing anyway, so a lost link cannot hold it up. */
const FORGET_WAIT_MS = 2000;

forgetButton.addEventListener("click", () => {
  if (bridge === null) return;
  // Tell the bridge first so the transcript is forgotten whether or not a call is up.
  const told = bridge.send("conversation.end", {}).then((outcome) => {
    if (!outcome.ok) console.warn(`End conversation failed: ${outcome.message}`);
  });
  const waited = new Promise<void>((resolve) => setTimeout(resolve, FORGET_WAIT_MS));
  void Promise.race([told, waited]).then(() => {
    transcript.forgetCurrentSession();
    transcriptList.replaceChildren(createElement("li", "empty", "Nothing said yet."));
    voice.end();
  });
});

// ---------- Start-up ----------

render();
bridge?.start();
if (isLocal) {
  setInterval(() => {
    if (visibleRing() !== null) render();
  }, 250);
}

// Leaving the page ends the call: the tab closing, navigating away, or a reload. The hang-up
// uses `keepalive` to outlive the page. The bridge also notices a vanished socket on its own, so
// a crashed tab is covered too.
window.addEventListener("pagehide", () => {
  audioDevices.setActive(false);
  decide({ type: "pagehide" });
});

/** How long a local page waits for the bridge's first state before the page treats the bridge as unreachable. */
const FIRST_STATE_WAIT_MS = 3000;

// A remote link is opened to take the call, so its call starts on load; the link copy records
// whether opening is sufficient to start it, and a spent link (or a reloaded phone, which
// rejoins instead) starts nothing. A local page follows the bridge to offer pickup for a ring
// or defer to the tab carrying a call.
decide({
  type: "loaded", remote: !isLocal, linkSpent: linkSpentOnLoad || reloadedPhone,
  startOnOpen: transport.mode === "mailbox" && sealedMeta(START_ON_OPEN_META_NAME) === "yes",
});
if (reloadedPhone) beginPhoneRejoin("reload");
if (!isLocal) {
  let offline = !navigator.onLine;
  window.addEventListener("offline", () => {
    offline = true;
    phone.record("network", "offline");
    beginPhoneRejoin("offline");
  });
  window.addEventListener("online", () => {
    phone.record("network", "online");
    if (!offline) return;
    offline = false;
    if (beginPhoneRejoin("offline") && voice.state === "idle") queuePhoneRejoin(0);
  });
  document.addEventListener("visibilitychange", () => {
    phone.record("visibility", document.hidden ? "hidden" : "visible");
  });
}
if (isLocal) {
  setTimeout(() => {
    decide({ type: "no-state-yet" });
  }, FIRST_STATE_WAIT_MS);
}
