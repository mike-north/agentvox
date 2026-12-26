/**
 * The bridge every conformance harness runs against: a real `AgentVoxServer` on loopback with only
 * OpenAI's network replaced by local answers. A harness starts it on a chosen port (0 for any), so
 * a restart can bring a new bridge up where surfaces expect the old one. With `mailbox` it also
 * turns remote links on over that in-memory store, with a minimal page copy to upload.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectClientEvent } from "openai/resources/live/sideband/sideband";
import { DEFAULT_CONFIG } from "../../src/config.js";
import type { LiveSessionDeps, SidebandEvents, SidebandLike } from "../../src/openai/live-session.js";
import type { MailboxTimings } from "../../src/mailbox/mailbox.js";
import type { MailboxStore } from "../../src/mailbox/s3-store.js";
import type { EventSink } from "../../src/observability/events.js";
import type { CommandRunner } from "../../src/claude/run-command.js";
import type { BoundSession } from "../../src/claude/bound-session.js";
import { AgentVoxServer } from "../../src/server.js";
import { privateHome } from "../support/private-home.js";

/** What a bridge needs beyond its port: remote links over a fake store, and where events go. */
export interface BridgeExtras {
  readonly home?: string;
  readonly standbyEnabled?: boolean;
  /** Lets the work brief quote terminal work, as `VOX_BRIEF_TERMINAL_WORK=on` does. */
  readonly briefTerminalWork?: boolean;
  /** Allows tests to exercise unanswered pickup without waiting for the production deadline. */
  readonly placementWaitMs?: () => number;
  readonly mailbox?: { readonly store: MailboxStore; readonly timings?: Partial<MailboxTimings> };
  readonly emit?: EventSink;
  /** Gives the bridge a stop route; the hook is what the process would do to exit. */
  readonly exit?: () => void;
  /** Observes an event at the moment the scripted voice transport accepts it. */
  readonly onVoiceSend?: (event: ConnectClientEvent) => void;
  /** Resolves synthetic sessions without reading the user's running sessions. */
  readonly resolveBoundSession?: (sessionId: string) => Promise<BoundSession>;
  /** Selects whether Call can validate a reported socket on this synthetic host. */
  readonly socketValidationSupported?: () => Promise<boolean>;
  /** Replaces ownership checks without running lsof or inspecting a real inbox. */
  readonly validateSessionSocket?: (path: string) => Promise<number>;
  /** Replaces every external command so listing and interrupt detection stay synthetic. */
  readonly commands?: CommandRunner;
  /** Keeps listing-based inbox existence checks inside a test-owned directory. */
  readonly listingSocketDir?: string;
  /** Resolves the listing fallback without reading real sessions. */
  readonly resolveListedSession?: (sessionId: string) => Promise<BoundSession>;
  /** Replaces session creation to exercise voice preparation failures without a network. */
  readonly createSession?: LiveSessionDeps["createSession"];
  /** Leaves the specified sideband connecting until the test opens or disconnects it. */
  readonly connectingSideband?: number;
  readonly setupReconnectMs?: number;
  /** Override the phone continuation window for lifecycle tests. */
  readonly phoneRejoinMinutes?: number;
  /** Supplies a known call token to a test of reply delivery. */
  readonly mintReplyToken?: () => string;
}

/** A sideband that accepts everything and drops once the session asks to close. */
class FakeSideband implements SidebandLike {
  /** The fake transport accepts appends immediately unless a test holds it connecting. */
  isOpen = true;
  /** While true, a `session.close` is remembered rather than acted on, holding a hang-up in "ending". */
  held = false;
  #closeRequested = false;
  readonly sent: ConnectClientEvent[] = [];
  readonly #onOpen: (() => void)[] = [];
  readonly #onClose: ((close: SidebandEvents["close"][0]) => void)[] = [];
  readonly #onEvent: ((event: unknown) => void)[] = [];

  constructor(private readonly onSend?: BridgeExtras["onVoiceSend"]) {}

  on<K extends keyof SidebandEvents>(event: K, listener: (...args: SidebandEvents[K]) => void): void {
    // TypeScript cannot narrow K and the listener together across the generic index.
    const l: unknown = listener;
    if (event === "open") this.#onOpen.push(l as () => void);
    if (event === "close") this.#onClose.push(l as (close: SidebandEvents["close"][0]) => void);
    if (event === "event") this.#onEvent.push(l as (event: unknown) => void);
  }

  send(event: ConnectClientEvent): void {
    this.sent.push(event);
    this.onSend?.(event);
    if (event.type !== "session.close") return;
    if (this.held) this.#closeRequested = true;
    else this.close();
  }

  /** Stops holding closes, and acts on one that was asked for meanwhile. */
  release(): void {
    this.held = false;
    if (this.#closeRequested) this.close();
  }

  event(event: unknown): void {
    for (const listener of this.#onEvent) listener(event);
  }

  /** Ends from the service side, without a person asking for it. */
  drop(reason: string): void {
    this.event({ type: "session.closed", reason });
  }

  open(): void {
    this.isOpen = true;
    for (const listener of this.#onOpen.splice(0)) listener();
  }

  close(): void {
    this.isOpen = false;
    for (const l of this.#onClose.splice(0)) l({ code: 1006, reason: "", unsent: 0 });
  }
}

/** OpenAI's network, answered locally. */
function fakeOpenAi(
  sidebands: FakeSideband[],
  { connectingSideband, onVoiceSend }: Pick<BridgeExtras, "connectingSideband" | "onVoiceSend">,
): LiveSessionDeps {
  let created = 0;
  return {
    createSession: () => {
      created += 1;
      return Promise.resolve({ session: { id: `live_${String(created)}` }, transport: { type: "webrtc", sdp: FAKE_SDP_ANSWER } });
    },
    connect: () => {
      const sideband = new FakeSideband(onVoiceSend);
      sideband.isOpen = sidebands.length + 1 !== connectingSideband;
      sidebands.push(sideband);
      return sideband;
    },
  };
}

/** The SDP answer every call this bridge opens is given; it never belongs in an event. */
export const FAKE_SDP_ANSWER = "v=0 answer";

/** A running fixture bridge and the controls a harness has over its fake voice transport. */
export interface StartedBridge {
  readonly server: AgentVoxServer;
  readonly port: number;
  /** How many sidebands the voice service has attached. */
  readonly sidebandCount: () => number;
  readonly openSideband: () => void;
  readonly disconnectSideband: () => void;
  /** Delivers a scripted service event to the latest call. */
  readonly voiceEvent: (event: unknown, sideband?: number) => void;
  readonly setVoiceWritable: (writable: boolean) => void;
  /** Appends handed to a voice transport by zero-based index, defaulting to the latest. */
  readonly voiceSends: (sideband?: number) => readonly ConnectClientEvent[];
  /** Ends the latest call from the service side, as the model's network would. */
  readonly dropCall: (reason: string) => void;
  /**
   * Holds the latest call's transport open when it is asked to close, so a hang-up stays "ending"
   * until the returned release is called.
   */
  readonly holdClose: () => () => void;
}

export async function startBridge(port: number, extras: BridgeExtras = {}): Promise<StartedBridge> {
  const publicDir = mkdtempSync(join(tmpdir(), "agentvox-public-"));
  const { mailbox, emit, exit } = extras;
  if (mailbox !== undefined) writeFileSync(join(publicDir, "remote.html"), "<!doctype html><html><head></head><body></body></html>");
  const sidebands: FakeSideband[] = [];
  const server = new AgentVoxServer({
    config: {
      ...DEFAULT_CONFIG,
      port,
      openBrowser: false,
      openaiApiKey: "test-key-not-real",
      openaiProjectId: "test-project",
      ...(extras.phoneRejoinMinutes === undefined ? {} : { phoneRejoinMinutes: extras.phoneRejoinMinutes }),
      standbyEnabled: extras.standbyEnabled ?? DEFAULT_CONFIG.standbyEnabled,
      briefTerminalWork: extras.briefTerminalWork ?? DEFAULT_CONFIG.briefTerminalWork,
      ...(mailbox === undefined ? {} : { mailbox: { bucket: "fake-bucket-not-real", region: "us-test-1" } }),
    },
    publicDir,
    home: extras.home ?? privateHome(),
    liveSessionDeps: { ...fakeOpenAi(sidebands, extras), ...(extras.createSession === undefined ? {} : { createSession: extras.createSession }) },
    presence: { probe: { processAlive: () => true, socketExists: () => Promise.resolve(true) }, intervalMs: 60_000 },
    ...(mailbox === undefined ? {} : { mailboxStore: mailbox.store }),
    ...(mailbox?.timings === undefined ? {} : { mailboxTimings: mailbox.timings }),
    ...(emit === undefined ? {} : { emit }),
    ...(extras.mintReplyToken === undefined ? {} : { mintReplyToken: extras.mintReplyToken }),
    ...(exit === undefined ? {} : { exit }),
    ...(extras.resolveBoundSession === undefined ? {} : { resolveBoundSession: extras.resolveBoundSession }),
    ...(extras.socketValidationSupported === undefined ? {} : { socketValidationSupported: extras.socketValidationSupported }),
    ...(extras.validateSessionSocket === undefined ? {} : { validateSessionSocket: extras.validateSessionSocket }),
    ...(extras.commands === undefined ? {} : { commands: extras.commands }),
    ...(extras.setupReconnectMs === undefined ? {} : { setupReconnectMs: extras.setupReconnectMs }),
    ...(extras.placementWaitMs === undefined ? {} : { placementWaitMs: extras.placementWaitMs }),
    ...(extras.listingSocketDir === undefined ? {} : { listingSocketDir: extras.listingSocketDir }),
    ...(extras.resolveListedSession === undefined ? {} : { resolveListedSession: extras.resolveListedSession }),
  });
  return {
    server,
    port: await server.listen(),
    sidebandCount: () => sidebands.length,
    openSideband: () => { sidebands.at(-1)?.open(); },
    disconnectSideband: () => { sidebands.at(-1)?.close(); },
    voiceEvent: (event, sideband = -1) => sidebands.at(sideband)?.event(event),
    setVoiceWritable: (writable) => {
      const sideband = sidebands.at(-1);
      if (sideband === undefined) throw new Error("no call transport");
      sideband.isOpen = writable;
    },
    voiceSends: (sideband = -1) => sidebands.at(sideband)?.sent ?? [],
    dropCall: (reason) => sidebands.at(-1)?.drop(reason),
    holdClose: () => {
      const sideband = sidebands.at(-1);
      if (sideband === undefined) throw new Error("no call to hold");
      sideband.held = true;
      return () => {
        sideband.release();
      };
    },
  };
}
