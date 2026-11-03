/**
 * Entry point of the companion page: the microphone and speaker for one voice call to a Claude
 * Code session. It wires the static markup in `public/index.html` to
 *
 *  - the {@link VoiceClient} for the microphone/WebRTC call and the live transcript,
 *  - an {@link AudioMeter} that drives the visualiser and judges who is speaking,
 *  - the bridge's event stream (`/api/events`, local page only) for the pipeline's bridge and
 *    session nodes, the remote-link card, and hang-ups from the terminal,
 *  - a {@link Transport} chosen at load time from the URL fragment.
 *
 * The page runs in one of two modes. Served by the local bridge it shows the bridge's state and
 * can mint remote links. Opened on a phone from a remote link (`body.mailbox`) it has no bridge
 * to reach: it strips the link from the address bar, starts the call at once through the
 * mailbox, and during the call reads the bridge and session state from the sealed status the
 * bridge writes there (unknown outside a call). The link is one-shot: once an attempt has gone
 * through the mailbox, the page says to ask for a fresh link.
 *
 * Mute lives on this page, which holds the microphone. The page follows the call's mute state as
 * the bridge reports it (so a mute pressed in the terminal takes effect here) and reports its own
 * presses through {@link Transport.reportMute}; {@link MuteSync} keeps a fresh press from being
 * undone by a status that left the bridge before the press reached it.
 *
 * Everything the page shows is derived by {@link deriveCallView} from one {@link CallFacts}
 * snapshot that this module keeps current; rendering never decides anything on its own. The
 * bridge's side of those facts is the domain {@link BridgeState}: the event stream's status, and
 * on the phone the mailbox's, are read into it through {@link bridgeStateFromStatus}.
 *
 * The page's session decisions (start the call or defer to another tab that holds it, hand over
 * on a reload, close once the other tab's call ends, end the call when the bridge restarted, hang
 * up when the page is left) are made by {@link PageSession}; this module feeds it what happens
 * and carries out the effects it returns.
 */
import { CALLER_META_NAME, ROUTES_META_NAME } from "../mailbox/link.js";
import { userNameFromSearch } from "../core/user-name.js";
import { AudioMeter, BAR_COUNT } from "./audio-meter.js";
import { nextSeek } from "./seek.js";
import { WAVE_VERTICES, waveRingPath } from "./wave-ring.js";
import { deriveCallView, whoIsSpeaking, type CallFacts, type CallView, type NodeId } from "./call-view.js";
import { createElement, requireElement } from "./dom.js";
import { LaptopBusyError, LinkSpentError, spentLinkTransport } from "./mailbox-transport.js";
import { qrModules, qrPath } from "./qr.js";
import { TranscriptLog, type TranscriptChange, type TranscriptRole } from "./transcript.js";
import {
  CONVERSATION_END_PATH,
  MAILBOX_LINK_PATH,
  PAGE_FOCUS_PATH,
  VOICE_END_PATH,
  resolveTransport,
  type Transport,
} from "./transport.js";
import { MuteSync } from "./mute-sync.js";
import { VoiceClient, type VoiceState } from "./voice-client.js";
import { bridgeStateFromStatus } from "./legacy-status.js";
import { PageSession, type LocalCallPhase, type PageSessionEffect, type PageSessionInput } from "./page-session.js";
import {
  parseUiEvent,
  serverStatusSchema,
  type BridgeState,
  type MailboxStatus,
  type ServerStatus,
  type UiEvent,
} from "@agtvox/contracts";

// ---------- Elements ----------

const callView = requireElement("call", HTMLElement);
const viz = requireElement("viz", HTMLElement);
const barsEl = requireElement("bars", HTMLElement);
const waveRing = requireElement("ring-wave", SVGPathElement);
const wheelEl = requireElement("wheel", SVGSVGElement);
const reelEl = wheelEl.querySelector<SVGGElement>(".reel");
const startButton = requireElement("start", HTMLButtonElement);
const startLabel = requireElement("start-label", HTMLElement);
const startHint = requireElement("start-hint", HTMLElement);
const statusEl = requireElement("status", HTMLElement);
const statusText = requireElement("status-text", HTMLElement);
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

/** Content of a sealed `<meta>` tag in a remote link's page copy, or null on any other page. */
function sealedMeta(name: string): string | null {
  return document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? null;
}

// Resolved first so a remote link's fragment (it carries the call's key) leaves the address bar
// and history before anything else runs. The page's `?user=` names the call's user; it stays in
// the address bar so a reload keeps it.
const resolvedTransport = resolveTransport(
  location.hash,
  { routes: sealedMeta(ROUTES_META_NAME), caller: sealedMeta(CALLER_META_NAME) },
  userNameFromSearch(location.search),
);
/**
 * The remote page loaded without a usable link: a reload after the fragment was stripped, or a
 * mangled link. It is not on the bridge's origin, so falling back to local mode would only send
 * requests to the storage host; the page instead shows that the link is spent and does nothing.
 */
const linkSpentOnLoad = servedAsRemotePage && resolvedTransport.mode === "local";
const transport: Transport = linkSpentOnLoad ? spentLinkTransport(resolvedTransport.clientId) : resolvedTransport;
if (transport.mode === "mailbox") {
  history.replaceState(null, "", location.pathname + location.search);
  document.body.classList.add("mailbox");
}
const isLocal = transport.fetch !== null && !linkSpentOnLoad;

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
  error: linkSpentOnLoad ? new LinkSpentError().message : null,
  bridge: isLocal ? { stream: "waiting", state: null } : null,
  page: "active",
  endedHow: null,
  endedDetail: null,
  linkSpent: linkSpentOnLoad,
  linkRefused: false,
  // The bridge records this page's mute only through a best-effort report, so no press is ever
  // shown as waiting on it.
  muteSyncing: false,
};

let view: CallView = deriveCallView(facts);

function update(patch: Partial<CallFacts>): void {
  Object.assign(facts, patch);
  view = deriveCallView(facts);
  render();
}

// ---------- Rendering ----------

/** A mint request is in flight; New link stays disabled until it settles. */
let minting = false;

function render(): void {
  const screen = view.screen;
  const onNotice = screen.kind === "ended" || screen.kind === "duplicate";
  callView.hidden = onNotice;
  notice.hidden = !onNotice;
  notice.classList.toggle("duplicate", screen.kind === "duplicate");
  if (screen.kind === "ended") {
    noticeTitle.textContent = screen.title;
    noticeDetail.textContent = screen.detail;
    goToTabButton.hidden = true;
  } else if (screen.kind === "duplicate") {
    noticeTitle.textContent = "Another tab holds this call";
    noticeDetail.textContent = "Only one tab carries the audio.";
    goToTabButton.hidden = !screen.canRaise;
  }

  const starting = screen.kind === "start";
  startButton.hidden = !starting;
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
  statusEl.hidden = starting && screen.hint !== null;

  viz.dataset["mode"] = view.visual;
  statusEl.dataset["tone"] = view.status.tone;
  statusText.textContent = view.status.text;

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
  endButton.disabled = !view.canEnd;
  remoteNewButton.disabled = minting || !view.remoteLink.canMint;
  remoteBusy.hidden = view.remoteLink.hint === null;
  remoteBusy.textContent = view.remoteLink.hint ?? "";
  if (view.visual === "quiet") restBars();
}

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
 * Reflects one transcript change in the list. The list follows the newest turn unless the user
 * has scrolled up to read something earlier, in which case their position is left alone.
 */
function renderTranscriptChange(change: TranscriptChange): void {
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

/** Keeps this page's microphone mute and the bridge's record of it in step; see `mute-sync.ts`. */
const muteSync = new MuteSync();

/**
 * Applies a mute change the bridge reports for this page's call (pressed at the terminal). Only
 * a page with a live call follows it: the bridge carries one call, so its mute is that call's.
 */
function followBridgeMute(state: BridgeState | null): void {
  if (state === null || facts.voice !== "live" || state.call.phase !== "live") return;
  const next = muteSync.remote(state.muted, facts.muted, Date.now());
  if (next !== null) voice.setMuted(next);
}

// ---------- Bridge status (local page) ----------

/**
 * The bridge run the event stream's states are attributed to. The stream does not say which run
 * of the bridge sent a status, so every status counts as one run and the new-run rule of
 * {@link PageSession} stays idle on this transport.
 */
const EVENT_STREAM_RUN = "sse";

/** The state a status from the laptop's bridge describes; a phone holding the call is its media. */
function laptopBridgeState(status: ServerStatus): BridgeState {
  return bridgeStateFromStatus(status, status.mailbox?.remoteLive === true ? "phone" : "laptop");
}

function renderStatus(status: ServerStatus): void {
  const state = laptopBridgeState(status);
  update({ bridge: { stream: "open", state } });
  // The card needs the link itself, which only the status carries; the state holds its id alone.
  renderMailbox(status.mailbox);
  followBridgeMute(state);
  decide({ type: "state", run: EVENT_STREAM_RUN, state });
}

/** The pending remote link, if any; what "Copy link" copies. */
let pendingRemoteLink: string | null = null;

/** The link the QR code currently shows, so a status push with the same link does not redraw it. */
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

/** The remote-link card and its toggle exist only when remote links are configured. */
function renderMailbox(mailbox: MailboxStatus | null): void {
  remoteToggle.hidden = mailbox === null;
  if (mailbox === null) {
    remoteCard.hidden = true;
    remoteToggle.setAttribute("aria-expanded", "false");
    return;
  }
  const pending = mailbox.pending;
  pendingRemoteLink = pending?.link ?? null;
  if (pending !== null) {
    remoteNote.textContent = `Remote link ready until ${new Date(pending.expiresAt).toLocaleTimeString()}. Open it on the phone; it works once.`;
  } else {
    remoteNote.textContent = mailbox.remoteLive ? "The phone has joined." : "No remote link yet.";
  }
  // Shown as a code to scan (and copyable), never as a link to follow: opening it here would start
  // a call through the mailbox from this browser and use up the one-shot link.
  renderRemoteQr(pending?.link ?? null);
  remoteCopyButton.disabled = pending === null;
}

remoteToggle.addEventListener("click", () => {
  const open = remoteCard.hidden;
  remoteCard.hidden = !open;
  remoteToggle.setAttribute("aria-expanded", String(open));
});

remoteCopyButton.addEventListener("click", () => {
  const link = pendingRemoteLink;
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
  if (transport.fetch === null) return;
  minting = true;
  render();
  transport
    // The link's call addresses the same person this page does.
    .fetch(MAILBOX_LINK_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transport.userName === null ? {} : { user: transport.userName }),
    })
    .then(async (res) => {
      // On success the bridge publishes the new link in its status; only failures need a word here.
      if (res.ok) return;
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      remoteNote.textContent = `New remote link failed: ${typeof body?.error === "string" ? body.error : `status ${String(res.status)}`}`;
    })
    .catch((err: unknown) => {
      remoteNote.textContent = `New remote link failed: ${err instanceof Error ? err.message : String(err)}`;
    })
    .finally(() => {
      minting = false;
      render();
    });
});

function handleUiEvent(event: UiEvent): void {
  switch (event.kind) {
    case "status":
      renderStatus(event.status);
      break;
    case "caption":
      // While this page holds the call it already receives timed fragments over the data
      // channel; the server's untimed copy is only for a page that is just watching.
      if (facts.voice === "idle") renderTranscriptChange(transcript.addText(event.role, event.text));
      break;
    case "log":
      if (event.level !== "info") console.warn(event.message);
      break;
    case "heartbeat":
      streamHealth.beat(event.everyMs);
      break;
    case "call":
      if (event.state === "moved-to-phone") movedToPhone();
      else if (event.state === "ended-by-agent") endedByAgent();
      else endedByTerminal();
      break;
  }
}

/**
 * Health of the page's event stream, judged by the beats the bridge sends. A missed beat means
 * events may be lost even though nothing errored, so the bridge reads as lost after
 * `STALE_BEATS` intervals without one; any received event counts as life.
 */
const STALE_BEATS = 2.5;
const DEFAULT_BEAT_MS = 15_000;
const streamHealth = {
  lastAt: 0,
  everyMs: DEFAULT_BEAT_MS,
  beat(everyMs: number): void {
    this.everyMs = everyMs;
    this.alive();
  },
  alive(): void {
    this.lastAt = Date.now();
    if (facts.bridge !== null && facts.bridge.stream !== "open") update({ bridge: { ...facts.bridge, stream: "open" } });
  },
  lost(): void {
    if (facts.bridge !== null && facts.bridge.stream !== "lost") update({ bridge: { ...facts.bridge, stream: "lost" } });
  },
  check(): void {
    if (this.lastAt !== 0 && Date.now() - this.lastAt > this.everyMs * STALE_BEATS) this.lost();
  },
};

function connectEventStream(eventsUrl: string): void {
  const source = new EventSource(eventsUrl);
  source.addEventListener("open", () => {
    streamHealth.alive();
  });
  source.addEventListener("message", (message: MessageEvent<unknown>) => {
    if (typeof message.data !== "string") return;
    const event = parseUiEvent(message.data);
    if (!event) return;
    streamHealth.alive();
    handleUiEvent(event);
  });
  source.addEventListener("error", () => {
    // EventSource reconnects on its own; just reflect the interruption.
    streamHealth.lost();
  });
  setInterval(() => {
    streamHealth.check();
  }, 1000);
}

// ---------- Page lifecycle: ended, duplicate ----------

/**
 * The page is a per-call transport: once its call is over the tab has no purpose, so it closes
 * itself. Browsers only honour that for a tab with no further history (which is what the start
 * command opens) or one a script opened, so the ended notice is left showing as the fallback.
 */
function closeTab(detail: string, how: "ended" | "moved" = "ended"): void {
  update({ page: "ended", endedHow: how, endedDetail: detail });
  window.close();
}

/** The terminal hung up: drop the call and close. */
function endedByTerminal(): void {
  voice.end();
  closeTab("Disconnected from the terminal. You can close this tab.");
}

/** The voice agent hung up because the user asked it to: drop the call and close. */
function endedByAgent(): void {
  voice.end();
  closeTab("Claude hung up. You can close this tab.");
}

/** A phone opened a remote link and took this tab's call over: drop the call and close. */
function movedToPhone(): void {
  voice.end();
  closeTab("You can close this tab.", "moved");
}

/** The bridge ended this page's call by restarting under it: drop the call and close. */
function endedByBridgeRestart(): void {
  voice.end();
  closeTab("The bridge restarted, so this call ended. You can close this tab.");
}

/** The page's normal title: the product name, as in `index.html`. */
const PAGE_TITLE = "Agent Vox";
/** Title that marks a duplicate tab, so the bridge's focus request skips it. */
const DUPLICATE_TITLE = "Agent Vox · see other tab";

/**
 * Shows that another tab already holds the call (see {@link PageSession}). This tab must not
 * start a second call; it only offers to raise the live tab (local pages only, where the bridge
 * can ask the browser).
 */
function enterDuplicate(): void {
  document.title = DUPLICATE_TITLE;
  update({ page: "duplicate" });
}

function leaveDuplicate(): void {
  document.title = PAGE_TITLE;
  update({ page: "active" });
}

/** Tells the bridge to hang up this page's call by a request that outlives the page. */
function sendHangUp(): void {
  if (transport.fetch === null) return;
  void transport
    .fetch(VOICE_END_PATH, {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: transport.clientId }),
    })
    .catch(() => undefined);
}

// ---------- Session decisions ----------

const pageSession = new PageSession({ now: () => Date.now() });

/** Feeds one input to {@link PageSession} and carries out its effects, in order. */
function decide(input: PageSessionInput): void {
  for (const effect of pageSession.handle(input)) carryOut(effect);
}

function carryOut(effect: PageSessionEffect): void {
  switch (effect.kind) {
    case "start-call":
      void voice.start();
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
      endedByBridgeRestart();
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
  if (transport.fetch === null) return;
  transport
    .fetch(PAGE_FOCUS_PATH, { method: "POST" })
    .then(async (res) => {
      const body = (await res.json()) as { focused?: boolean };
      if (body.focused !== true) noticeDetail.textContent = "The bridge could not find the live tab in a browser.";
    })
    .catch((err: unknown) => {
      noticeDetail.textContent = `Go to that tab failed: ${err instanceof Error ? err.message : String(err)}`;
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

/** Error for a used-up link; keeps the attempt's own error when it already says what to do. */
function spentError(): string {
  const spent = new LinkSpentError().message;
  const error = facts.error;
  if (error === null || error === spent) return spent;
  // Expired and unreadable-answer errors already ask for a fresh link; the rest need the hint.
  return /fresh (one|link)/.test(error) ? error : `${error} ${spent}`;
}

/** Stops the phone's watch of the bridge's status; set while one runs. */
let bridgeWatch: AbortController | null = null;

/**
 * Keeps the phone's watch of the bridge running exactly while a call is being set up or is up.
 * Outside a call nothing writes the status, so the nodes go back to unknown.
 */
function followBridge(state: VoiceState): void {
  const watch = transport.watchBridge;
  if (watch === null) return;
  if (state === "idle") {
    bridgeWatch?.abort();
    bridgeWatch = null;
    if (facts.bridge !== null) update({ bridge: null });
    return;
  }
  if (bridgeWatch !== null) return;
  const controller = new AbortController();
  bridgeWatch = controller;
  watch((reading) => {
    if (controller.signal.aborted) return;
    // The phone reads the status of the call it holds itself.
    const state = reading.status === null ? null : bridgeStateFromStatus(reading.status, "phone");
    update({ bridge: { stream: reading.stream, state } });
    if (reading.stream === "open") followBridgeMute(state);
  }, controller.signal);
}

function onVoiceState(state: VoiceState): void {
  decide({ type: "local-call", phase: localCallPhase(state) });
  followBridge(state);
  const wasOnCall = facts.voice === "live" || facts.voice === "closing";
  if (facts.voice !== "idle" && state === "idle") transcript.endSession();
  const patch: Partial<MutableFacts> = { voice: state };
  if (state === "connecting") {
    patch.error = null;
    muteSync.reset();
  }
  if (state !== "live") patch.speaking = null;
  if (state === "idle" && mailboxAttempted) {
    patch.linkSpent = true;
    patch.error = spentError();
  }
  update(patch);
  if (state === "live") startLoop();
  // The call this tab carried is over (hung up here, by the far end, or dropped): close it. A
  // failure while connecting is not a finished call, so the page stays for its error.
  if (wasOnCall && state === "idle" && facts.page === "active") {
    closeTab("You can close this tab.");
  }
}

// Read before the transport strips the query: `?autostart=1` (set by the /voice command's
// opener) starts the call as soon as the page loads, so the user need not press anything.
const autostart = new URLSearchParams(location.search).get("autostart") === "1";

const voice = new VoiceClient(
  remoteAudio,
  {
    onState: onVoiceState,
    onTranscript: (role, delta, startMs, endMs) => {
      renderTranscriptChange(transcript.addDelta(role, delta, startMs, endMs));
    },
    onMuteChanged: (muted) => {
      update({ muted });
    },
    // Mailbox failures (expired link, no answer, busy laptop) arrive here already in the spec's
    // wording, as the error's message.
    onError: (message) => {
      console.warn(message);
      update({ error: message });
    },
    onMicrophone: (microphone) => {
      update({ microphone });
    },
    onPeer: (peer) => {
      update({ peer });
    },
    onStreams: (microphone, output) => {
      meter.attach(microphone, output);
    },
    onAudioBlocked: (needsAudioTap) => {
      update({ needsAudioTap });
    },
  },
  (sdp, clientId, signal) => {
    if (transport.mode === "mailbox") mailboxAttempted = true;
    return transport.exchange(sdp, clientId, signal).catch((err: unknown) => {
      if (err instanceof LaptopBusyError) update({ linkRefused: true });
      throw err;
    });
  },
  transport.clientId,
);

startButton.addEventListener("click", () => {
  meter.resume();
  if (facts.needsAudioTap) {
    voice.resumeAudio();
    return;
  }
  void voice.start();
});
endButton.addEventListener("click", () => {
  voice.end();
});
muteButton.addEventListener("click", () => {
  if (facts.voice !== "live") return;
  const muted = !facts.muted;
  voice.setMuted(muted);
  muteSync.local(muted, Date.now());
  transport.reportMute?.(muted);
});
// The audio context starts suspended until a gesture; any tap on the page counts.
document.addEventListener("pointerdown", () => {
  meter.resume();
});

forgetButton.hidden = !isLocal;
forgetButton.addEventListener("click", () => {
  if (transport.fetch === null) return;
  // Tell the bridge first so the transcript is forgotten whether or not a call is up.
  transport
    .fetch(CONVERSATION_END_PATH, { method: "POST" })
    .then((res) => {
      if (!res.ok) console.warn(`End conversation failed: ${String(res.status)}`);
    })
    .catch((err: unknown) => {
      console.warn("End conversation failed", err);
    })
    .finally(() => {
      transcriptList.replaceChildren(createElement("li", "empty", "Nothing said yet."));
      voice.end();
    });
});

// ---------- Start-up ----------

render();
if (isLocal && transport.eventsUrl !== null) connectEventStream(transport.eventsUrl);

// Leaving the page ends the call: the tab closing, navigating away, or a reload. The hang-up
// uses `keepalive` to outlive the page. The bridge also notices a vanished event stream on its
// own, so a crashed tab is covered too.
window.addEventListener("pagehide", () => {
  decide({ type: "pagehide" });
});

if (autostart) {
  history.replaceState(null, "", location.pathname + location.search.replace(/[?&]autostart=1/, "").replace(/^&/, "?"));
}

/** How long a local page waits for the bridge's first state before an autostart goes ahead. */
const FIRST_STATE_WAIT_MS = 3000;

// A remote link is opened to take the call, so its call starts on load (a browser that wants a
// gesture first leaves the start button showing: one tap then starts it); a spent link starts
// nothing. A local page holds off until it knows whether another tab already holds the call.
decide({ type: "loaded", autostart, remote: !isLocal, linkSpent: linkSpentOnLoad });
const bridgeFetch = isLocal ? transport.fetch : null;
if (bridgeFetch !== null) {
  setTimeout(() => {
    decide({ type: "no-state-yet" });
  }, FIRST_STATE_WAIT_MS);
  bridgeFetch("/api/state")
    .then(async (res) => {
      const parsed = res.ok ? serverStatusSchema.safeParse(await res.json()) : null;
      if (parsed?.success === true) decide({ type: "state", run: EVENT_STREAM_RUN, state: laptopBridgeState(parsed.data) });
      else decide({ type: "no-state-yet" });
    })
    .catch(() => {
      decide({ type: "no-state-yet" });
    });
}
