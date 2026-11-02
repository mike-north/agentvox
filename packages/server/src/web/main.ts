/**
 * Entry point of the companion page: wires the static markup in `public/index.html` to
 *
 *  - the server's event stream (`/api/events`) for status chips, the whiteboard and the log,
 *  - the {@link VoiceClient} for the microphone/WebRTC conversation and the live transcript,
 *  - a {@link Transport} chosen at load time: same-origin on the local bridge, or the hosted
 *    relay (with a session code) when the page was opened from another device.
 *
 * All state shown here is either pushed by the server or reported by the voice client; this
 * module keeps no model of its own beyond what the DOM needs.
 */
import type { ServerStatus, UiEvent } from "../core/contracts.js";
import { TranscriptLog, type TranscriptChange, type TranscriptRole } from "./transcript.js";
import { createElement, requireElement } from "./dom.js";
import {
  CONVERSATION_END_PATH,
  PAGE_FOCUS_PATH,
  VOICE_END_PATH,
  forgetSessionCode,
  resolveTransport,
  type Transport,
} from "./relay-transport.js";
import { parseUiEvent } from "./ui-events.js";
import { VoiceClient, type VoiceState } from "./voice-client.js";
import { WhiteboardView } from "./whiteboard.js";

/** Most log entries kept in the list. */
const MAX_LOG_ENTRIES = 60;

type ChipState = "on" | "off" | "warn";

const startButton = requireElement("start", HTMLButtonElement);
const muteButton = requireElement("mute", HTMLButtonElement);
const endButton = requireElement("end", HTMLButtonElement);
const endConversationButton = requireElement("end-conversation", HTMLButtonElement);
const voiceNote = requireElement("voice-note", HTMLElement);
const duplicatePanel = requireElement("duplicate-panel", HTMLElement);
const goToTabButton = requireElement("go-to-tab", HTMLButtonElement);
const remoteAudio = requireElement("remote-audio", HTMLAudioElement);
const transcriptList = requireElement("transcript", HTMLElement);
const boardPanel = document.querySelector<HTMLElement>("section.board");
const logList = requireElement("log", HTMLElement);
const chips = {
  stream: requireElement("chip-stream", HTMLElement),
  session: requireElement("chip-session", HTMLElement),
  voice: requireElement("chip-voice", HTMLElement),
  delegation: requireElement("chip-delegation", HTMLElement),
  permission: requireElement("chip-permission", HTMLElement),
  hooks: requireElement("chip-hooks", HTMLElement),
  relay: requireElement("chip-relay", HTMLElement),
};
const relayPanel = requireElement("relay-panel", HTMLElement);
const relayCode = requireElement("relay-code", HTMLElement);
const relayLink = requireElement("relay-link", HTMLAnchorElement);

const whiteboard = new WhiteboardView(
  requireElement("board-title", HTMLElement),
  requireElement("board-body", HTMLElement),
  requireElement("board-updated", HTMLElement),
);
const transcript = new TranscriptLog();
let muted = false;
let voiceState: VoiceState = "idle";

function setChip(chip: HTMLElement, text: string, state: ChipState): void {
  chip.textContent = text;
  chip.dataset.state = state;
}

const ROLE_LABEL: Record<TranscriptRole, string> = { user: "You", assistant: "Voice" };

/**
 * Reflects one transcript change in the list. The list follows the newest turn unless the user
 * has scrolled up to read something earlier, in which case their position is left alone.
 */
function renderTranscriptChange(change: TranscriptChange): void {
  const nearBottom =
    transcriptList.scrollHeight - transcriptList.scrollTop - transcriptList.clientHeight < 40;
  transcriptList.querySelector(".empty")?.remove();
  const id = `turn-${String(change.turn.id)}`;
  let item = document.getElementById(id);
  if (item === null) {
    item = createElement("li", change.turn.role);
    item.id = id;
    item.append(createElement("span", "who", ROLE_LABEL[change.turn.role]), createElement("span", "text"));
    transcriptList.append(item);
    while (transcriptList.children.length > 200) transcriptList.firstElementChild?.remove();
  }
  const text = item.querySelector(".text");
  if (text) text.textContent = change.turn.text;
  if (nearBottom || change.created) transcriptList.scrollTop = transcriptList.scrollHeight;
}

function addLog(level: "info" | "warn" | "error", message: string): void {
  const item = createElement("li", `log-${level}`);
  const time = createElement("time", undefined, new Date().toLocaleTimeString());
  item.append(time, createElement("span", undefined, message));
  logList.prepend(item);
  while (logList.children.length > MAX_LOG_ENTRIES) logList.lastElementChild?.remove();
}

let lastVoiceConnected: boolean | null = null;

function renderStatus(status: ServerStatus): void {
  if (lastVoiceConnected === true && !status.voiceConnected) liveCallEndedElsewhere();
  lastVoiceConnected = status.voiceConnected;
  const session = status.boundSession;
  setChip(chips.session, session ? `Session: ${session.label}` : "No Claude session", session ? "on" : "off");
  setChip(chips.voice, status.voiceConnected ? "Voice connected" : "Voice off", status.voiceConnected ? "on" : "off");
  setChip(
    chips.delegation,
    status.activeDelegationId ? "Claude is working" : "Claude idle",
    status.activeDelegationId ? "on" : "off",
  );
  const pending = status.pendingPermission;
  chips.permission.hidden = pending === null;
  if (pending) setChip(chips.permission, `Permission pending: ${pending.toolName}`, "warn");
  setChip(chips.hooks, status.hooksSeen ? "Hooks live" : "No hooks seen yet", status.hooksSeen ? "on" : "warn");
  renderRelay(status.relay);
}

/** Shows the session code on the local page so it can be typed on another device. */
function renderRelay(relay: ServerStatus["relay"]): void {
  chips.relay.hidden = relay === null;
  relayPanel.hidden = relay === null || transport.mode === "relay";
  if (relay === null) return;
  setChip(chips.relay, relay.connected ? "Relay connected" : "Relay unreachable", relay.connected ? "on" : "warn");
  relayCode.textContent = relay.code;
  if (relay.pageUrl !== null) {
    relayLink.href = relay.pageUrl;
    relayLink.textContent = relay.pageUrl;
    relayLink.hidden = false;
  } else {
    relayLink.hidden = true;
  }
}

function handleUiEvent(event: UiEvent): void {
  switch (event.kind) {
    case "status":
      renderStatus(event.status);
      break;
    case "whiteboard":
      whiteboard.show(event.board);
      // The board earns its space only while there is something on it.
      if (boardPanel) boardPanel.hidden = event.board === null;
      break;
    case "caption":
      // While this page holds the call it already receives timed fragments over the data
      // channel; the server's untimed copy is only for a page that is just watching.
      if (voiceState === "idle") renderTranscriptChange(transcript.addText(event.role, event.text));
      break;
    case "log":
      addLog(event.level, event.message);
      break;
    case "heartbeat":
      streamHealth.beat(event.everyMs);
      break;
    case "call":
      endedByTerminal();
      break;
  }
}

/**
 * The page is a per-call transport: once its call is over the tab has no purpose, so it closes
 * itself. Browsers only honour that for a tab with no further history (which is what the
 * start command opens) or one a script opened, so `note` is left showing as the fallback.
 */
function closeTab(note: string): void {
  document.body.classList.add("ended");
  voiceNote.textContent = note;
  window.close();
}

/** The terminal hung up: drop the call and close. */
function endedByTerminal(): void {
  voice.end();
  addLog("info", "The call was ended from the terminal.");
  closeTab("Disconnected from the terminal. You can close this tab.");
}

/**
 * A tab opened while another tab already holds the call. It must not start a second call; it
 * only offers to raise the live tab (local pages only, where the bridge can ask the browser).
 * The moment the live call ends this tab closes too, except in the first seconds after it
 * loaded: a reload lands here while the old page's hang-up is still in flight, and that is a
 * handover, so the tab takes the call instead.
 */
const HANDOVER_MS = 3000;
let duplicateSince: number | null = null;
let wantsAutostart = false;

/** Title suffix that marks a duplicate tab, so the bridge's focus request skips it. */
const DUPLICATE_TITLE = "voice-claude · see other tab";

function enterDuplicate(): void {
  duplicateSince = Date.now();
  document.title = DUPLICATE_TITLE;
  document.body.classList.add("duplicate");
  duplicatePanel.hidden = false;
  goToTabButton.hidden = transport.mode === "relay";
  addLog("info", "Another tab already holds this voice chat.");
}

function leaveDuplicate(): void {
  duplicateSince = null;
  document.title = "voice-claude";
  document.body.classList.remove("duplicate");
  duplicatePanel.hidden = true;
}

function liveCallEndedElsewhere(): void {
  if (duplicateSince === null) return;
  const handover = Date.now() - duplicateSince < HANDOVER_MS;
  leaveDuplicate();
  if (handover) {
    if (wantsAutostart) void voice.start();
    return;
  }
  closeTab("The voice chat ended. You can close this tab.");
}

goToTabButton.addEventListener("click", () => {
  transport
    .fetch(PAGE_FOCUS_PATH, { method: "POST" })
    .then(async (res) => {
      const body = (await res.json()) as { focused?: boolean };
      if (body.focused !== true) addLog("warn", "The bridge could not find the live tab in a browser.");
    })
    .catch((err: unknown) => {
      addLog("warn", `Go to that tab failed: ${err instanceof Error ? err.message : String(err)}`);
    });
});

/**
 * Health of the page's event stream, judged by the beats the bridge (or relay) sends. A missed
 * beat means events such as whiteboard updates may be lost even though nothing errored, so the
 * chip turns stale after `STALE_BEATS` intervals without one; EventSource errors show as
 * reconnecting; any received event counts as life.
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
    setChip(chips.stream, "Bridge stream live", "on");
  },
  reconnecting(): void {
    setChip(chips.stream, "Bridge stream reconnecting…", "warn");
  },
  check(): void {
    if (this.lastAt === 0) return;
    if (Date.now() - this.lastAt > this.everyMs * STALE_BEATS) {
      setChip(chips.stream, "Bridge stream stale; reload if this persists", "warn");
    }
  },
};
setInterval(() => {
  streamHealth.check();
}, 1000);

const VOICE_NOTES: Record<VoiceState, string> = {
  idle: "Voice is off.",
  connecting: "Connecting…",
  live: "Listening. Speak any time; you can interrupt.",
  closing: "Finishing the conversation…",
};

function renderVoiceState(state: VoiceState): void {
  const wasOnCall = voiceState === "live" || voiceState === "closing";
  if (voiceState !== "idle" && state === "idle") transcript.endSession();
  voiceState = state;
  startButton.disabled = state !== "idle";
  endButton.disabled = state === "idle" || state === "closing";
  // Ending the conversation is also meaningful after a dropped call, so only a close in flight
  // disables it.
  endConversationButton.disabled = state === "closing";
  muteButton.disabled = state !== "live";
  voiceNote.textContent = VOICE_NOTES[state];
  // The call this tab carried is over (hung up here, by the far end, or dropped): close it. A
  // failure while connecting is not a finished call, so the page stays for its error.
  if (wasOnCall && state === "idle" && !document.body.classList.contains("ended")) {
    closeTab("The voice chat ended. You can close this tab.");
  }
}

function renderMuted(): void {
  muteButton.textContent = muted ? "Unmute" : "Mute";
  muteButton.setAttribute("aria-pressed", String(muted));
}

// Read before the transport strips the query: `?autostart=1` (set by the /voice command's
// opener) starts the call as soon as the page loads, so the user need not press anything.
const autostart = new URLSearchParams(location.search).get("autostart") === "1";

const transport: Transport = await resolveTransport({
  search: location.search,
  storage: safeSessionStorage(),
  ask: (message) => prompt(message),
  stripQuery: () => {
    history.replaceState(null, "", location.pathname);
  },
});

function safeSessionStorage(): Storage | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

const voice = new VoiceClient(remoteAudio, {
  onState: renderVoiceState,
  onTranscript: (role, delta, startMs, endMs) => {
    renderTranscriptChange(transcript.addDelta(role, delta, startMs, endMs));
  },
  onMuteChanged: (value) => {
    muted = value;
    renderMuted();
  },
  onError: (message) => {
    addLog("error", message);
    voiceNote.textContent = message;
  },
}, transport);

startButton.addEventListener("click", () => {
  document.body.classList.remove("ended");
  void voice.start();
});
endButton.addEventListener("click", () => {
  voice.end();
});
endConversationButton.addEventListener("click", () => {
  // Tell the bridge first so the transcript is forgotten whether or not a call is up.
  transport
    .fetch(CONVERSATION_END_PATH, { method: "POST" })
    .then((res) => {
      if (!res.ok) addLog("warn", `End conversation failed: ${String(res.status)}`);
    })
    .catch((err: unknown) => {
      addLog("warn", `End conversation failed: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      voice.end();
    });
});
muteButton.addEventListener("click", () => {
  voice.setMuted(!muted);
});

function connectEventStream(): void {
  const source = new EventSource(transport.eventsUrl);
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
    streamHealth.reconnecting();
    setChip(chips.session, transport.mode === "relay" ? "Bridge unreachable via relay" : "Server unreachable", "warn");
  });
}

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  whiteboard.refresh();
});

if (transport.mode === "relay") {
  addLog("info", `Connected through the relay with session code ${transport.code ?? ""}.`);
  // A code the relay no longer knows should not be reused silently on the next load.
  void transport.fetch("/api/state").then((res) => {
    if (res.status === 404) {
      forgetSessionCode(safeSessionStorage());
      addLog("error", "The relay does not know this session code; reload and enter a new one.");
    }
  });
}
renderVoiceState("idle");
renderMuted();
chips.permission.hidden = true;
connectEventStream();

// Leaving the page ends the call: the tab closing, navigating away, or a reload. `keepalive`
// lets the request outlive the page. The bridge also notices a vanished event stream on its
// own, so a crashed tab is covered too.
window.addEventListener("pagehide", () => {
  if (voiceState === "idle") return;
  void transport
    .fetch(VOICE_END_PATH, {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: transport.clientId }),
    })
    .catch(() => undefined);
});

wantsAutostart = autostart;
if (autostart) {
  history.replaceState(null, "", location.pathname + location.search.replace(/[?&]autostart=1/, "").replace(/^&/, "?"));
}
// One tab per call: if another tab already holds one, this tab defers to it instead of
// starting a second call. Only once that is known does an autostart go ahead.
transport
  .fetch("/api/state")
  .then(async (res) => {
    const live = res.ok && ((await res.json()) as { voiceConnected?: boolean }).voiceConnected === true;
    if (live) {
      lastVoiceConnected = true;
      enterDuplicate();
    } else if (wantsAutostart) {
      void voice.start();
    }
  })
  .catch(() => {
    if (wantsAutostart) void voice.start();
  });
