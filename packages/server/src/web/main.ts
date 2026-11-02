/**
 * Entry point of the companion page: wires the static markup in `public/index.html` to
 *
 *  - the server's event stream (`/api/events`) for status chips, the whiteboard, the remote-link
 *    panel and the log,
 *  - the {@link VoiceClient} for the microphone/WebRTC conversation and the live transcript,
 *  - a {@link Transport} chosen at load time from the URL fragment.
 *
 * The page runs in one of two modes. Served by the local bridge it shows the bridge's state and
 * can mint remote links. Opened on a phone from a remote link (`body.mailbox`) it has no bridge
 * to reach: it strips the link from the address bar, starts the call at once through the
 * mailbox, and shows only the call itself (voice panel, transcript, log), driven by the WebRTC
 * data channel. The link is one-shot: once an attempt has gone through the mailbox, Start stays
 * disabled and the page says to ask for a fresh link.
 *
 * All state shown here is either pushed by the server or reported by the voice client; this
 * module keeps no model of its own beyond what the DOM needs.
 */
import type { MailboxStatus, ServerStatus, UiEvent } from "../core/contracts.js";
import { TranscriptLog, type TranscriptChange, type TranscriptRole } from "./transcript.js";
import { createElement, requireElement } from "./dom.js";
import {
  CONVERSATION_END_PATH,
  MAILBOX_LINK_PATH,
  PAGE_FOCUS_PATH,
  VOICE_END_PATH,
  resolveTransport,
  type Transport,
} from "./transport.js";
import { LinkSpentError, spentLinkTransport } from "./mailbox-transport.js";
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
const remotePanel = requireElement("remote-panel", HTMLElement);
const remoteNote = requireElement("remote-note", HTMLElement);
const remoteLink = requireElement("remote-link", HTMLElement);
const remoteCopyButton = requireElement("remote-copy", HTMLButtonElement);
const remoteNewButton = requireElement("remote-new", HTMLButtonElement);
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
  remote: requireElement("chip-remote", HTMLElement),
};

/** Marks the copy of the page uploaded for remote links; mirrors `scripts/build-remote.mjs`. */
const REMOTE_PAGE_META = 'meta[name="voice-claude-page"][content="remote"]';
const servedAsRemotePage = document.querySelector(REMOTE_PAGE_META) !== null;

// Resolved first so a remote link's fragment (it carries the call's key) leaves the address bar
// and history before anything else runs.
const resolvedTransport = resolveTransport(location.hash);
/**
 * The remote page loaded without a usable link: a reload after the fragment was stripped, or a
 * mangled link. It is not on the bridge's origin, so falling back to local mode would only send
 * requests to the storage host; the page instead shows that the link is spent and does nothing.
 */
const linkSpent = servedAsRemotePage && resolvedTransport.mode === "local";
const transport: Transport = linkSpent ? spentLinkTransport(resolvedTransport.clientId) : resolvedTransport;
if (transport.mode === "mailbox") {
  history.replaceState(null, "", location.pathname + location.search);
  document.body.classList.add("mailbox");
}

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
  renderMailbox(status.mailbox);
}

/** The pending remote link, if any; what "Copy link" copies. */
let pendingRemoteLink: string | null = null;

/** Shows the remote-link state; the panel and chip exist only when remote links are configured. */
function renderMailbox(mailbox: MailboxStatus | null): void {
  remotePanel.hidden = mailbox === null;
  chips.remote.hidden = mailbox === null;
  const pending = mailbox?.pending ?? null;
  pendingRemoteLink = pending?.link ?? null;
  if (mailbox === null) return;
  setChip(chips.remote, "Remote link", pending !== null || mailbox.remoteLive ? "on" : "off");
  if (pending !== null) {
    remoteNote.textContent = `Remote link ready until ${new Date(pending.expiresAt).toLocaleTimeString()}`;
  } else {
    remoteNote.textContent = mailbox.remoteLive ? "Remote page joined" : "No remote link";
  }
  // Shown as text to copy, never as a link to follow: opening it here would start a call through
  // the mailbox from this browser and use up the one-shot link.
  remoteLink.hidden = pending === null;
  remoteLink.textContent = pending?.link ?? "";
  remoteCopyButton.disabled = pending === null;
}

remoteCopyButton.addEventListener("click", () => {
  const link = pendingRemoteLink;
  if (link === null) return;
  navigator.clipboard.writeText(link).then(
    () => {
      addLog("info", "Remote link copied.");
    },
    (err: unknown) => {
      addLog("warn", `Copying the remote link failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  );
});

remoteNewButton.addEventListener("click", () => {
  if (transport.fetch === null) return;
  remoteNewButton.disabled = true;
  transport
    .fetch(MAILBOX_LINK_PATH, { method: "POST" })
    .then(async (res) => {
      // On success the bridge publishes the new link in its status; only failures need a word here.
      if (res.ok) return;
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const reason = typeof body?.error === "string" ? body.error : `status ${String(res.status)}`;
      addLog("error", `New remote link failed: ${reason}`);
    })
    .catch((err: unknown) => {
      addLog("error", `New remote link failed: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      remoteNewButton.disabled = false;
    });
});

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
  goToTabButton.hidden = transport.fetch === null;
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
  if (transport.fetch === null) return;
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
 * Health of the page's event stream, judged by the beats the bridge sends. A missed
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

/** Voice chip on a remote page, where no bridge status exists to drive it. */
const VOICE_CHIP: Record<VoiceState, { readonly text: string; readonly state: ChipState }> = {
  idle: { text: "Voice off", state: "off" },
  connecting: { text: "Voice connecting…", state: "warn" },
  live: { text: "Voice connected", state: "on" },
  closing: { text: "Voice closing…", state: "warn" },
};

/**
 * The last problem the voice client reported for the current attempt. It stays in the note once
 * the client has fallen back to idle (a failed connect is followed by the idle state, which must
 * not wipe the reason, e.g. an expired remote link), and is cleared by the next attempt.
 */
let voiceError: string | null = null;

/**
 * Whether this remote page has already put an attempt through the mailbox. The link carries one
 * offer, so after that attempt settles there is nothing left to call: Start stays disabled. An
 * attempt that failed before reaching the exchange (the microphone was refused, or the browser
 * wanted a gesture first) does not count, so one tap can still start the call.
 */
let mailboxAttempted = false;
let linkUsed = false;

/** Note for a used-up link; keeps the attempt's own error when it already says what to do. */
function spentNote(): string {
  const spent = new LinkSpentError().message;
  if (voiceError === null || voiceError === spent) return spent;
  // Expired and unreadable-answer errors already ask for a fresh link; the rest need the hint.
  return /fresh (one|link)/.test(voiceError) ? voiceError : `${voiceError} ${spent}`;
}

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
  if (state === "idle" && mailboxAttempted) linkUsed = true;
  startButton.disabled = linkSpent || linkUsed || state !== "idle";
  endButton.disabled = state === "idle" || state === "closing";
  // Ending the conversation is also meaningful after a dropped call, so only a close in flight
  // disables it.
  endConversationButton.disabled = state === "closing";
  muteButton.disabled = state !== "live";
  if (state === "connecting") voiceError = null;
  if (state === "idle" && linkUsed) voiceNote.textContent = spentNote();
  else voiceNote.textContent = state === "idle" && voiceError !== null ? voiceError : VOICE_NOTES[state];
  if (transport.mode === "mailbox") setChip(chips.voice, VOICE_CHIP[state].text, VOICE_CHIP[state].state);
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

const voice = new VoiceClient(remoteAudio, {
  onState: renderVoiceState,
  onTranscript: (role, delta, startMs, endMs) => {
    renderTranscriptChange(transcript.addDelta(role, delta, startMs, endMs));
  },
  onMuteChanged: (value) => {
    muted = value;
    renderMuted();
  },
  // Mailbox failures (expired link, no answer, busy laptop) arrive here already in the spec's
  // wording, as the error's message.
  onError: (message) => {
    voiceError = message;
    addLog("error", message);
    voiceNote.textContent = message;
  },
}, (sdp, clientId, signal) => {
  if (transport.mode === "mailbox") mailboxAttempted = true;
  return transport.exchange(sdp, clientId, signal);
}, transport.clientId);

startButton.addEventListener("click", () => {
  document.body.classList.remove("ended");
  void voice.start();
});
endButton.addEventListener("click", () => {
  voice.end();
});
endConversationButton.addEventListener("click", () => {
  if (transport.fetch === null) {
    voice.end();
    return;
  }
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
    streamHealth.reconnecting();
    setChip(chips.session, "Server unreachable", "warn");
  });
}

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  whiteboard.refresh();
});

renderVoiceState("idle");
renderMuted();
chips.permission.hidden = true;
if (transport.eventsUrl !== null) connectEventStream(transport.eventsUrl);
// A remote page has no event stream; its only link to the laptop is the call it is making.
if (transport.mode === "mailbox") setChip(chips.stream, "Remote page", linkSpent ? "off" : "on");
if (linkSpent) {
  document.body.classList.add("ended");
  voiceError = new LinkSpentError().message;
  voiceNote.textContent = voiceError;
}

// Leaving the page ends the call: the tab closing, navigating away, or a reload. `keepalive`
// lets the request outlive the page. The bridge also notices a vanished event stream on its
// own, so a crashed tab is covered too.
window.addEventListener("pagehide", () => {
  if (voiceState === "idle" || transport.fetch === null) return;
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
const bridgeFetch = transport.fetch;
if (linkSpent) {
  // Nothing to call and nobody to ask: the note says to get a fresh link.
} else if (bridgeFetch === null) {
  // A remote link is opened to take the call, so the call starts on load. A browser that wants a
  // gesture first leaves the page idle with Start enabled: one tap then starts it.
  void voice.start();
} else {
  // One tab per call: if another tab already holds one, this tab defers to it instead of
  // starting a second call. Only once that is known does an autostart go ahead.
  bridgeFetch("/api/state")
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
}
