/**
 * Entry point of the companion page: wires the static markup in `public/index.html` to
 *
 *  - the server's event stream (`/api/events`) for status chips, the whiteboard and the log,
 *  - the {@link VoiceClient} for the microphone/WebRTC conversation and live captions.
 *
 * All state shown here is either pushed by the server or reported by the voice client; this
 * module keeps no model of its own beyond what the DOM needs.
 */
import type { ServerStatus, UiEvent } from "../core/contracts.js";
import { CaptionTracker, type CaptionRole } from "./captions.js";
import { createElement, requireElement } from "./dom.js";
import { parseUiEvent } from "./ui-events.js";
import { VoiceClient, type VoiceState } from "./voice-client.js";
import { WhiteboardView } from "./whiteboard.js";

/** Most log entries kept in the list. */
const MAX_LOG_ENTRIES = 60;

type ChipState = "on" | "off" | "warn";

const startButton = requireElement("start", HTMLButtonElement);
const muteButton = requireElement("mute", HTMLButtonElement);
const endButton = requireElement("end", HTMLButtonElement);
const voiceNote = requireElement("voice-note", HTMLElement);
const remoteAudio = requireElement("remote-audio", HTMLAudioElement);
const captionLines: Record<CaptionRole, HTMLElement> = {
  user: requireElement("caption-user", HTMLElement),
  assistant: requireElement("caption-assistant", HTMLElement),
};
const logList = requireElement("log", HTMLElement);
const chips = {
  session: requireElement("chip-session", HTMLElement),
  voice: requireElement("chip-voice", HTMLElement),
  delegation: requireElement("chip-delegation", HTMLElement),
  permission: requireElement("chip-permission", HTMLElement),
  hooks: requireElement("chip-hooks", HTMLElement),
};

const whiteboard = new WhiteboardView(
  requireElement("board-title", HTMLElement),
  requireElement("board-body", HTMLElement),
  requireElement("board-updated", HTMLElement),
);
const captions = new CaptionTracker();
let muted = false;

function setChip(chip: HTMLElement, text: string, state: ChipState): void {
  chip.textContent = text;
  chip.dataset.state = state;
}

function setCaption(role: CaptionRole, text: string): void {
  captionLines[role].textContent = text;
  captionLines[role].classList.toggle("empty", text === "");
}

function addLog(level: "info" | "warn" | "error", message: string): void {
  const item = createElement("li", `log-${level}`);
  const time = createElement("time", undefined, new Date().toLocaleTimeString());
  item.append(time, createElement("span", undefined, message));
  logList.prepend(item);
  while (logList.children.length > MAX_LOG_ENTRIES) logList.lastElementChild?.remove();
}

function renderStatus(status: ServerStatus): void {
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
}

function handleUiEvent(event: UiEvent): void {
  switch (event.kind) {
    case "status":
      renderStatus(event.status);
      break;
    case "whiteboard":
      whiteboard.show(event.board);
      break;
    case "caption":
      setCaption(event.role, captions.setText(event.role, event.text));
      break;
    case "log":
      addLog(event.level, event.message);
      break;
  }
}

const VOICE_NOTES: Record<VoiceState, string> = {
  idle: "Voice is off.",
  connecting: "Connecting…",
  live: "Listening. Speak any time; you can interrupt.",
  closing: "Finishing the conversation…",
};

function renderVoiceState(state: VoiceState): void {
  startButton.disabled = state !== "idle";
  endButton.disabled = state === "idle" || state === "closing";
  muteButton.disabled = state !== "live";
  voiceNote.textContent = VOICE_NOTES[state];
  if (state === "connecting") {
    captions.reset();
    setCaption("user", "");
    setCaption("assistant", "");
  }
}

function renderMuted(): void {
  muteButton.textContent = muted ? "Unmute" : "Mute";
  muteButton.setAttribute("aria-pressed", String(muted));
}

const voice = new VoiceClient(remoteAudio, {
  onState: renderVoiceState,
  onTranscript: (role, delta, startMs, endMs) => {
    setCaption(role, captions.addDelta(role, delta, startMs, endMs));
  },
  onMuteChanged: (value) => {
    muted = value;
    renderMuted();
  },
  onError: (message) => {
    addLog("error", message);
    voiceNote.textContent = message;
  },
});

startButton.addEventListener("click", () => {
  void voice.start();
});
endButton.addEventListener("click", () => {
  voice.end();
});
muteButton.addEventListener("click", () => {
  voice.setMuted(!muted);
});

function connectEventStream(): void {
  const source = new EventSource("/api/events");
  source.addEventListener("message", (message: MessageEvent<unknown>) => {
    if (typeof message.data !== "string") return;
    const event = parseUiEvent(message.data);
    if (event) handleUiEvent(event);
  });
  source.addEventListener("error", () => {
    // EventSource reconnects on its own; just reflect the interruption.
    setChip(chips.session, "Server unreachable", "warn");
  });
}

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  whiteboard.refresh();
});

renderVoiceState("idle");
renderMuted();
setCaption("user", "");
setCaption("assistant", "");
chips.permission.hidden = true;
connectEventStream();
