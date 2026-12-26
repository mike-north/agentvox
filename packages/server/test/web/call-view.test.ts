/**
 * Tests for the companion page's view derivation: which screen shows, how each pipeline node and
 * link reads, what the visualiser and status line show, and who counts as speaking. Expected
 * values follow the companion page brief (pipeline of four nodes read like a network diagnostic,
 * visualiser as the main surface, ended and duplicate states, "unknown" for what the phone copy
 * cannot observe).
 *
 * @see ../../../../docs/superpowers/specs/2026-11-01-companion-page-brief.md
 */
import { describe, expect, it } from "vitest";
import {
  type CallFacts,
  type NodeId,
  type PipelineNode,
  SPEAKING_LEVEL,
  deriveCallView,
  linkBetween,
  whoIsSpeaking,
} from "../../src/web/call-view.js";
import type { BridgeSessionState, BridgeState, CallStandby } from "@agtvox/contracts";

const SESSION: BridgeSessionState = {
  agent: "claude-code",
  label: "agentvox",
  cwd: "/repo",
  id: "s-1",
  bindingGeneration: 1,
  reachable: true,
  activitySeen: true,
};

/** A laptop call with a bound, reachable session that has reported in, and nothing in flight. */
const HEALTHY_STATE: BridgeState = {
  call: { phase: "live", media: "laptop", placement: null },
  muted: false,
  session: SESSION,
  agent: { requests: [], lastEnded: null },
  permission: null,
  remoteLink: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};

/** {@link HEALTHY_STATE} with the bound session changed. */
function withSession(patch: Partial<BridgeSessionState>): BridgeState {
  return { ...HEALTHY_STATE, session: { ...SESSION, ...patch } };
}

/** {@link HEALTHY_STATE} with one spoken request handed over and not yet answered. */
function working(requestId: string): BridgeState {
  return { ...HEALTHY_STATE, agent: { requests: [{ id: requestId, delivery: "delivered" }], lastEnded: null } };
}

/** A live local call with everything healthy and nobody speaking. */
const LIVE_LOCAL: CallFacts = {
  mode: "local",
  voice: "live",
  microphone: "on",
  microphoneProblem: null,
  peer: "ok",
  muted: false,
  speaking: null,
  needsAudioTap: false,
  error: null,
  bridge: { stream: "open", state: HEALTHY_STATE },
  page: "active",
  endedHow: null,
  endedDetail: null,
  linkSpent: false,
  linkRefused: null,
  muteSyncing: false,
};

const IDLE_LOCAL: CallFacts = { ...LIVE_LOCAL, voice: "idle", microphone: "off" };

describe("the destination beside Start call", () => {
  it("shows the current binding, including the replacement after an offer is refused", () => {
    expect(deriveCallView(IDLE_LOCAL).callDestination).toBe("agentvox");
    const replaced: CallFacts = {
      ...IDLE_LOCAL,
      error: "The selected session changed. Press Call again.",
      bridge: { stream: "open", state: withSession({ id: "s-2", label: "Another project", bindingGeneration: 2 }) },
    };
    expect(deriveCallView(replaced).callDestination).toBe("Another project");
    expect(deriveCallView({
      ...replaced,
      bridge: { stream: "open", state: { ...HEALTHY_STATE, session: null } },
    }).callDestination).toBeNull();
  });

  it("shows no destination for a stale snapshot, on a phone or without a Call button", () => {
    for (const facts of [
      { ...IDLE_LOCAL, bridge: null },
      { ...IDLE_LOCAL, bridge: { stream: "waiting", state: HEALTHY_STATE } },
      { ...IDLE_LOCAL, mode: "remote" },
      { ...IDLE_LOCAL, needsAudioTap: true },
      LIVE_LOCAL,
    ] as const) {
      expect(deriveCallView(facts).callDestination).toBeNull();
    }
  });
});

function node(facts: CallFacts, id: NodeId): PipelineNode {
  const found = deriveCallView(facts).nodes.find((n) => n.id === id);
  if (found === undefined) throw new Error(`no ${id} node`);
  return found;
}

describe("deriveCallView screens", () => {
  it("shows the call view while a call is live", () => {
    expect(deriveCallView(LIVE_LOCAL).screen).toEqual({ kind: "call" });
  });

  it("offers Start call when idle, with the last error as the hint", () => {
    expect(deriveCallView(IDLE_LOCAL).screen).toEqual({ kind: "start", label: "Start call", hint: null });
    expect(deriveCallView({ ...IDLE_LOCAL, error: "Microphone permission was refused." }).screen).toEqual({
      kind: "start",
      label: "Start call",
      hint: "Microphone permission was refused.",
    });
  });

  it("asks for one tap when the browser blocks audio, even mid-call", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, needsAudioTap: true }).screen).toEqual({
      kind: "start",
      label: "Tap to start audio",
      hint: "The browser needs one tap first",
    });
  });

  it("shows Call ended once the page has ended", () => {
    expect(deriveCallView({ ...IDLE_LOCAL, page: "ended" }).screen).toEqual({
      kind: "ended",
      title: "Call ended",
      detail: "You can close this tab.",
    });
    expect(deriveCallView({ ...IDLE_LOCAL, page: "ended", endedDetail: "Ended from the terminal." }).screen).toMatchObject({
      detail: "Ended from the terminal.",
    });
  });

  it("says the call moved to the phone when a phone took it over", () => {
    expect(
      deriveCallView({ ...IDLE_LOCAL, page: "ended", endedHow: "moved", endedDetail: "You can close this tab." }).screen,
    ).toEqual({ kind: "ended", title: "Call moved to your phone", detail: "You can close this tab." });
  });

  it("tells the phone another phone holds the call when the bridge refused its offer", () => {
    const refused: CallFacts = { ...IDLE_LOCAL, mode: "remote", bridge: null, linkSpent: true, linkRefused: "busy" };
    expect(deriveCallView(refused).screen).toEqual({
      kind: "ended",
      title: "Another phone has this call",
      detail: "Ask the laptop for a fresh link once that call ends.",
    });
  });

  it("tells the phone the laptop's Agent Vox is stopping when the bridge refused its offer for that", () => {
    const refused: CallFacts = { ...IDLE_LOCAL, mode: "remote", bridge: null, linkSpent: true, linkRefused: "stopping" };
    expect(deriveCallView(refused).screen).toEqual({
      kind: "ended",
      title: "Agent Vox on the laptop is stopping",
      detail: "Ask for a fresh link once it is running again.",
    });
  });

  it("shows the failed phone start and asks for a fresh link", () => {
    const refused: CallFacts = { ...IDLE_LOCAL, mode: "remote", bridge: null, linkSpent: true, linkRefused: "start-failed" };
    expect(deriveCallView(refused).screen).toEqual({
      kind: "ended",
      title: "Couldn't start the call on your phone",
      detail: "Ask for a new link on the laptop.",
    });
  });

  it("tells the phone the link is in use on another phone when the answer was addressed to another phone", () => {
    const taken: CallFacts = { ...IDLE_LOCAL, mode: "remote", bridge: null, linkSpent: true, linkRefused: "taken" };
    expect(deriveCallView(taken).screen).toEqual({
      kind: "ended",
      title: "This link is already in use on another phone",
      detail: "Ask for a new link on the laptop.",
    });
  });

  it("says a spent remote link is used up instead of offering a start", () => {
    const spent: CallFacts = { ...IDLE_LOCAL, mode: "remote", bridge: null, linkSpent: true };
    expect(deriveCallView(spent).screen).toEqual({
      kind: "ended",
      title: "This link is used up",
      detail: "Ask the laptop for a fresh remote link.",
    });
  });

  it("puts the duplicate-tab notice above everything, raisable only from the local page", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, page: "duplicate" }).screen).toEqual({ kind: "duplicate", canRaise: true });
    expect(
      deriveCallView({ ...LIVE_LOCAL, mode: "remote", bridge: null, page: "duplicate", linkSpent: true }).screen,
    ).toEqual({ kind: "duplicate", canRaise: false });
  });
});

describe("deriveCallView pipeline nodes", () => {
  it("orders the nodes mic, voice model, bridge, session", () => {
    expect(deriveCallView(LIVE_LOCAL).nodes.map((n) => n.id)).toEqual(["mic", "voice", "bridge", "session"]);
  });

  it("reads all four nodes as on for a healthy live call", () => {
    expect(deriveCallView(LIVE_LOCAL).nodes.map((n) => n.state)).toEqual(["on", "on", "on", "on"]);
  });

  it("marks the microphone muted without turning it off", () => {
    expect(node({ ...LIVE_LOCAL, muted: true }, "mic")).toEqual({
      id: "mic",
      state: "on",
      muted: true,
      description: "Microphone: on, muted",
    });
  });

  it("warns when microphone permission was refused", () => {
    expect(node({ ...IDLE_LOCAL, microphone: "denied" }, "mic").state).toBe("warning");
  });

  it("warns on the voice model while the peer connection is unstable", () => {
    expect(node({ ...LIVE_LOCAL, peer: "unstable" }, "voice")).toMatchObject({
      state: "warning",
      description: "Voice model: connection lost, retrying",
    });
  });

  it("shows connecting for the mic and voice model while a call starts", () => {
    const connecting: CallFacts = { ...IDLE_LOCAL, voice: "connecting" };
    expect(node(connecting, "mic").state).toBe("connecting");
    expect(node(connecting, "voice").state).toBe("connecting");
  });

  // The page names the laptop, not the bridge: "bridge" is not a word the person needs.
  it("never says bridge in a node's description, whatever the bridge's stream", () => {
    const streams: CallFacts["bridge"][] = [
      null,
      { stream: "open", state: HEALTHY_STATE },
      { stream: "waiting", state: null },
      { stream: "lost", state: HEALTHY_STATE },
    ];
    for (const bridge of streams) {
      for (const mode of ["local", "remote"] as const) {
        for (const n of deriveCallView({ ...LIVE_LOCAL, mode, bridge }).nodes) expect(n.description).not.toMatch(/bridge/i);
      }
    }
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "waiting", state: null } }, "bridge").description).toBe("Your laptop: connecting");
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "lost", state: HEALTHY_STATE } }, "bridge").description).toBe(
      "Your laptop: unreachable, retrying",
    );
  });

  it("lights the bridge and session on the phone from the mailbox status during its call", () => {
    const phone: CallFacts = { ...LIVE_LOCAL, mode: "remote", bridge: { stream: "open", state: HEALTHY_STATE } };
    expect(node(phone, "bridge")).toMatchObject({ state: "on", description: "Your laptop: on" });
    expect(node(phone, "session")).toMatchObject({ state: "on", description: "Claude session: agentvox, connected" });
    expect(deriveCallView(phone).links.every((l) => l === "solid")).toBe(true);
  });

  it("shows the phone's bridge as connecting until a first status, and lost once it goes quiet", () => {
    const waiting: CallFacts = { ...LIVE_LOCAL, mode: "remote", bridge: { stream: "waiting", state: null } };
    expect(node(waiting, "bridge").state).toBe("connecting");
    const lost: CallFacts = { ...LIVE_LOCAL, mode: "remote", bridge: { stream: "lost", state: HEALTHY_STATE } };
    expect(node(lost, "bridge").state).toBe("warning");
    expect(node(lost, "session").state).toBe("unknown");
  });

  it("reads the bridge and session as unknown on the phone copy outside a call, never down", () => {
    const remote: CallFacts = { ...LIVE_LOCAL, mode: "remote", bridge: null };
    expect(node(remote, "bridge")).toMatchObject({ state: "unknown", description: "Your laptop: unknown from this phone" });
    expect(node(remote, "session")).toMatchObject({ state: "unknown", description: "Claude session: unknown from this phone" });
  });

  it("warns when the bridge's event stream is lost and stops claiming the session", () => {
    const lost: CallFacts = { ...LIVE_LOCAL, bridge: { stream: "lost", state: HEALTHY_STATE } };
    expect(node(lost, "bridge").state).toBe("warning");
    expect(node(lost, "session").state).toBe("unknown");
  });

  // Regression: a call's first seconds showed a red "no hooks seen yet" fault, though hooks fire
  // only when Claude acts and none can have arrived before anything was asked.
  it("reads a reachable session as connected before any hook, while nothing has been asked", () => {
    const fresh: CallFacts = { ...LIVE_LOCAL, bridge: { stream: "open", state: withSession({ activitySeen: false }) } };
    expect(node(fresh, "session")).toMatchObject({ state: "on", description: "Claude session: agentvox, connected" });
    expect(deriveCallView(fresh).status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("stays connected before any hook while a request is still on its way", () => {
    const sending: BridgeState = {
      ...withSession({ activitySeen: false }),
      agent: { requests: [{ id: "r-1", delivery: "delivered" }], lastEnded: null },
    };
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "open", state: sending } }, "session").state).toBe("on");
  });

  it("warns once a request failed to reach a session that was never heard from", () => {
    const unheard: BridgeState = {
      ...withSession({ activitySeen: false }),
      agent: { requests: [], lastEnded: { id: "r-1", delivery: "undelivered" } },
    };
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "open", state: unheard } }, "session")).toMatchObject({
      state: "warning",
      description: "Claude session: agentvox, never heard from",
    });
  });

  // Regression (review of the quiet-start change): the plugin can report a request taken up
  // without any hook, so with broken hooks the page would say "connected" and "Claude is
  // working" forever.
  it("warns when the session took up a request and still no hook has come", () => {
    const takenUp: BridgeState = {
      ...withSession({ activitySeen: false }),
      agent: { requests: [{ id: "r-1", delivery: "taken-up" }], lastEnded: null },
    };
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "open", state: takenUp } }, "session")).toMatchObject({
      state: "warning",
      description: "Claude session: agentvox, never heard from",
    });
  });

  it("does not blame a session already heard from for an undelivered request", () => {
    const heard: BridgeState = { ...HEALTHY_STATE, agent: { requests: [], lastEnded: { id: "r-1", delivery: "undelivered" } } };
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "open", state: heard } }, "session").state).toBe("on");
  });

  it("warns that the session is disconnected once it is no longer reachable", () => {
    const gone: CallFacts = {
      ...LIVE_LOCAL,
      bridge: { stream: "open", state: withSession({ reachable: false }) },
    };
    expect(node(gone, "session")).toEqual({
      id: "session",
      state: "warning",
      muted: false,
      description: "Claude session: agentvox, disconnected",
    });
    // The break sits between the bridge and the session, and the status line names it.
    expect(deriveCallView(gone).links).toEqual(["solid", "solid", "broken"]);
    expect(deriveCallView(gone).status).toEqual({ text: "Claude session: agentvox, disconnected", tone: "problem" });
  });

  it("says disconnected rather than never heard from when a session that never reported in has gone", () => {
    const gone: CallFacts = {
      ...LIVE_LOCAL,
      bridge: { stream: "open", state: withSession({ reachable: false, activitySeen: false }) },
    };
    expect(node(gone, "session").description).toBe("Claude session: agentvox, disconnected");
  });

  it("reads the session as off when none is bound", () => {
    const unbound: CallFacts = { ...LIVE_LOCAL, bridge: { stream: "open", state: { ...HEALTHY_STATE, session: null } } };
    expect(node(unbound, "session").state).toBe("off");
  });

  it("says only that the session is connected, never what Claude is doing", () => {
    const busy: CallFacts = {
      ...LIVE_LOCAL,
      bridge: { stream: "open", state: working("d_1") },
    };
    expect(node(busy, "session")).toMatchObject({ state: "on", description: "Claude session: agentvox, connected" });
    const asking: CallFacts = {
      ...LIVE_LOCAL,
      bridge: {
        stream: "open",
        state: { ...HEALTHY_STATE, permission: { id: "r", toolName: "Bash", description: "ls" } },
      },
    };
    expect(node(asking, "session")).toMatchObject({ state: "on", description: "Claude session: agentvox, connected" });
  });
});

describe("deriveCallView pipeline health", () => {
  it("is healthy when every node is on", () => {
    expect(deriveCallView(LIVE_LOCAL).healthy).toBe(true);
  });

  it("stays healthy while muted: muting is a choice, not a fault", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, muted: true }).healthy).toBe(true);
  });

  it("is not healthy outside a call, or with any node needing attention", () => {
    expect(deriveCallView(IDLE_LOCAL).healthy).toBe(false);
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "lost", state: HEALTHY_STATE } }).healthy).toBe(false);
    expect(
      deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state: withSession({ reachable: false }) } }).healthy,
    ).toBe(false);
    expect(deriveCallView({ ...LIVE_LOCAL, mode: "remote", bridge: null }).healthy).toBe(false);
  });
});

describe("deriveCallView reel", () => {
  const busy = working("d-1");

  it("turns while Claude works on a spoken request", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state: busy } }).claudeWorking).toBe(true);
  });

  it("is still when Claude is idle", () => {
    expect(deriveCallView(LIVE_LOCAL).claudeWorking).toBe(false);
  });

  it("pauses while Claude waits for a permission", () => {
    const waiting = { ...busy, permission: { id: "p-1", toolName: "Bash", description: "run tests" } };
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state: waiting } }).claudeWorking).toBe(false);
  });

  it("stops when the session it was working in is gone", () => {
    const gone = { ...busy, session: { ...SESSION, reachable: false } };
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state: gone } }).claudeWorking).toBe(false);
  });

  it("does not claim Claude is working when the bridge cannot be heard from", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "lost", state: busy } }).claudeWorking).toBe(false);
    expect(deriveCallView({ ...LIVE_LOCAL, mode: "remote", bridge: null }).claudeWorking).toBe(false);
  });
});

describe("linkBetween", () => {
  it("is solid between two working nodes", () => {
    expect(linkBetween("on", "on")).toBe("solid");
  });

  it("breaks where a working node meets a failing one, locating the fault", () => {
    expect(linkBetween("on", "warning")).toBe("broken");
  });

  it("does not repeat a break downstream of a node that already failed", () => {
    expect(linkBetween("warning", "warning")).toBe("idle");
  });

  it("is pending while either end is connecting", () => {
    expect(linkBetween("on", "connecting")).toBe("pending");
    expect(linkBetween("connecting", "off")).toBe("pending");
  });

  it("is idle when either end is unknown", () => {
    expect(linkBetween("on", "unknown")).toBe("idle");
    expect(linkBetween("unknown", "unknown")).toBe("idle");
  });

  it("joins each adjacent pair in the derived view", () => {
    const gone: CallFacts = { ...LIVE_LOCAL, bridge: { stream: "open", state: withSession({ reachable: false }) } };
    expect(deriveCallView(gone).links).toEqual(["solid", "solid", "broken"]);
  });
});

describe("deriveCallView visualiser and status", () => {
  it("shows bars and Hearing you while the user speaks", () => {
    const v = deriveCallView({ ...LIVE_LOCAL, speaking: "user" });
    expect(v.visual).toBe("hearing");
    expect(v.status).toEqual({ text: "Hearing you", tone: "hearing" });
  });

  it("says Listening when live and quiet", () => {
    expect(deriveCallView(LIVE_LOCAL).status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("shows rings while the model replies, even when muted", () => {
    const v = deriveCallView({ ...LIVE_LOCAL, muted: true, speaking: "assistant" });
    expect(v.visual).toBe("replying");
    expect(v.status).toEqual({ text: "Replying", tone: "replying" });
  });

  it("goes quiet and says Muted while muted and the model is silent", () => {
    const v = deriveCallView({ ...LIVE_LOCAL, muted: true });
    expect(v.visual).toBe("quiet");
    expect(v.status).toEqual({ text: "Muted", tone: "muted" });
  });

  it("surfaces a failing node's description as a problem", () => {
    const gone: CallFacts = { ...LIVE_LOCAL, bridge: { stream: "open", state: withSession({ reachable: false }) } };
    expect(deriveCallView(gone).status).toEqual({
      text: "Claude session: agentvox, disconnected",
      tone: "problem",
    });
  });

  it("says Reconnecting while the peer is unstable", () => {
    expect(deriveCallView({ ...LIVE_LOCAL, peer: "unstable" }).status).toEqual({ text: "Reconnecting", tone: "pending" });
  });

  it("reports connecting, closing, idle and errors", () => {
    expect(deriveCallView({ ...IDLE_LOCAL, voice: "connecting" }).status.text).toBe("Connecting");
    expect(deriveCallView({ ...LIVE_LOCAL, voice: "closing" }).status.text).toBe("Ending the call");
    expect(deriveCallView(IDLE_LOCAL).status).toEqual({ text: "Not in a call", tone: "pending" });
    expect(deriveCallView({ ...IDLE_LOCAL, error: "No key" }).status).toEqual({ text: "No key", tone: "problem" });
  });
});

describe("deriveCallView controls", () => {
  it("enables Mute only while live and End while live or connecting", () => {
    expect(deriveCallView(LIVE_LOCAL)).toMatchObject({ canMute: true, canEnd: true });
    expect(deriveCallView({ ...IDLE_LOCAL, voice: "connecting" })).toMatchObject({ canMute: false, canEnd: true });
    expect(deriveCallView(IDLE_LOCAL)).toMatchObject({ canMute: false, canEnd: false });
  });

  // The mute button may show a cue while a press syncs to the bridge, but it always responds at
  // once, so the cue never changes what the button or the status line says.
  it("carries the mute syncing cue without changing anything else, muted or not", () => {
    for (const muted of [false, true]) {
      const settled = deriveCallView({ ...LIVE_LOCAL, muted, muteSyncing: false });
      const syncing = deriveCallView({ ...LIVE_LOCAL, muted, muteSyncing: true });
      expect(settled.muteSyncing).toBe(false);
      expect(syncing.muteSyncing).toBe(true);
      expect({ ...syncing, muteSyncing: false }).toEqual(settled);
    }
    const mic = deriveCallView({ ...LIVE_LOCAL, muted: true, muteSyncing: true }).nodes.find((n) => n.id === "mic");
    expect(mic).toMatchObject({ muted: true, description: "Microphone: on, muted" });
  });
});

describe("whoIsSpeaking", () => {
  it("is nobody below the speaking level", () => {
    expect(whoIsSpeaking(SPEAKING_LEVEL / 2, SPEAKING_LEVEL / 2, false)).toBeNull();
  });

  it("is the user when only the microphone is loud", () => {
    expect(whoIsSpeaking(0.3, 0, false)).toBe("user");
  });

  it("ignores the microphone while muted", () => {
    expect(whoIsSpeaking(0.3, 0, true)).toBeNull();
  });

  it("credits the model when its output is loud, since its voice leaks into the microphone", () => {
    expect(whoIsSpeaking(0.3, 0.2, false)).toBe("assistant");
  });
});

/**
 * Regression: the page offered "New link" during a call, and pressing it failed with "a call is
 * live". The bridge now mints during a laptop call (opening the link moves the call to the phone)
 * and refuses only while a phone holds the call.
 */
describe("deriveCallView remote link", () => {
  it("allows minting on the local page when no call is up", () => {
    const quiet: CallFacts = { ...IDLE_LOCAL, bridge: { stream: "open", state: { ...HEALTHY_STATE, call: { phase: "idle", media: null, placement: null } } } };
    expect(deriveCallView(quiet).remoteLink).toEqual({ canMint: true, hint: null });
  });

  it("allows minting during a laptop call, and says the link moves the call", () => {
    const hint = "Opening the link moves this call to the phone.";
    expect(deriveCallView(LIVE_LOCAL).remoteLink).toEqual({ canMint: true, hint });
    expect(deriveCallView({ ...IDLE_LOCAL, voice: "connecting" }).remoteLink).toEqual({ canMint: true, hint });
    // Another laptop tab's call, seen only through the bridge's status.
    expect(deriveCallView(IDLE_LOCAL).remoteLink).toEqual({ canMint: true, hint });
  });

  it("refuses while a phone holds the call", () => {
    const phoneLive: CallFacts = {
      ...IDLE_LOCAL,
      bridge: { stream: "open", state: { ...HEALTHY_STATE, call: { phase: "live", media: "phone", placement: null } } },
    };
    expect(deriveCallView(phoneLive).remoteLink).toEqual({ canMint: false, hint: "The phone has the call." });
  });

  it("never offers minting on the phone copy", () => {
    expect(deriveCallView({ ...IDLE_LOCAL, mode: "remote", bridge: null }).remoteLink).toEqual({ canMint: false, hint: null });
    // Not even while it reads the bridge's status during its call.
    const phone: CallFacts = { ...LIVE_LOCAL, mode: "remote", bridge: { stream: "open", state: HEALTHY_STATE } };
    expect(deriveCallView(phone).remoteLink).toEqual({ canMint: false, hint: null });
  });
});

/**
 * The delivery line's wording and tones are fixed by the architecture plan, Task 29. It reads only
 * `BridgeState.agent`, so none of these tests involve an event or a click.
 */
describe("deriveCallView requestDelivery", () => {
  /** An open stream carrying a state whose in-flight requests have the given delivery states. */
  function viewWith(
    deliveries: readonly ("queued" | "delivered" | "taken-up")[],
    lastEnded: BridgeState["agent"]["lastEnded"] = null,
    extra: Partial<BridgeState> = {},
  ) {
    const state: BridgeState = {
      ...HEALTHY_STATE,
      agent: { requests: deliveries.map((delivery, i) => ({ id: `r-${String(i)}`, delivery })), lastEnded },
      ...extra,
    };
    return deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state } });
  }

  it("says the request is being sent while the oldest is queued", () => {
    expect(viewWith(["queued"]).requestDelivery).toEqual({ tone: "pending", text: "Sending your request to Claude" });
  });

  it("says Claude has not yet received a delivered request", () => {
    expect(viewWith(["delivered"]).requestDelivery).toEqual({
      tone: "pending",
      text: "Waiting for Claude to receive your request",
    });
  });

  it("says Claude is working once the oldest is taken up", () => {
    expect(viewWith(["taken-up"]).requestDelivery).toEqual({ tone: "working", text: "Claude is working" });
  });

  it("bug: shell transport handoff appears as Claude working", () => {
    const session = HEALTHY_STATE.session;
    if (session === null) throw new Error("expected a bound session");
    expect(viewWith(["taken-up"], null, { session: { ...session, agent: "shell" } }).requestDelivery)
      .toEqual({ tone: "pending", text: "Waiting for the shell reply" });
  });

  it("describes the oldest request and counts the later ones", () => {
    expect(viewWith(["taken-up", "queued"]).requestDelivery).toEqual({
      tone: "working",
      text: "Claude is working · 1 more queued",
    });
    expect(viewWith(["delivered", "queued", "queued"]).requestDelivery).toEqual({
      tone: "pending",
      text: "Waiting for Claude to receive your request · 2 more queued",
    });
  });

  it("warns, in problem tone, that the last request was not received", () => {
    expect(viewWith([], { id: "r-9", delivery: "undelivered" }).requestDelivery).toEqual({
      tone: "problem",
      text: "Claude did not receive the last request",
    });
  });

  it("says, in problem tone, that a request whose session went away mid-turn may not have finished", () => {
    // Regression: it read "did not receive", though Claude had the request when its session died.
    expect(viewWith([], { id: "r-9", delivery: "unfinished" }).requestDelivery).toEqual({
      tone: "problem",
      text: "The last request may not have finished",
    });
  });

  it("names the session the call moved from when its last request was withdrawn there", () => {
    const moved = { agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "r-8", status: "withdrawn" as const } } };
    expect(viewWith([], null, moved).requestDelivery).toEqual({
      tone: "problem",
      text: "Claude did not receive the last request in other-repo",
    });
  });

  it("says plainly, as no problem, that a request handed over before the move waits in the session the call left", () => {
    // Regression: it read "did not receive … in other-repo", though that session had the request
    // and runs it after its current work.
    const moved = { agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "r-8", status: "handed-over" as const } } };
    expect(viewWith([], null, moved).requestDelivery).toEqual({
      tone: "pending",
      text: "Your last request is still with other-repo: Claude picks it up there after its current work",
    });
  });

  it("does not blame the session the call moved to for a request lost in the one it left", () => {
    const moved: BridgeState = {
      ...withSession({ activitySeen: false }),
      agent: { requests: [], lastEnded: null, movedFrom: { label: "other-repo", request: "r-8", status: "withdrawn" } },
    };
    expect(node({ ...LIVE_LOCAL, bridge: { stream: "open", state: moved } }, "session")).toMatchObject({
      state: "on",
      description: "Claude session: agentvox, connected",
    });
  });

  it("keeps the warning only until a later request is in flight", () => {
    expect(viewWith(["queued"], { id: "r-9", delivery: "undelivered" }).requestDelivery?.tone).toBe("pending");
  });

  it("shows nothing when nothing is in flight or the last request was answered", () => {
    expect(viewWith([]).requestDelivery).toBeNull();
    expect(viewWith([], { id: "r-9", delivery: "answered" }).requestDelivery).toBeNull();
  });

  it("regression: never says Claude is working while it waits for a permission, but still counts later requests", () => {
    const permission = { id: "p-1", toolName: "Bash", description: "ls" };
    const view = viewWith(["taken-up"], null, { permission });
    expect(view.requestDelivery).toBeNull();
    expect(view.claudeWorking).toBe(false);
    expect(viewWith(["taken-up", "queued"], null, { permission }).requestDelivery).toEqual({ tone: "pending", text: "1 more queued" });
  });

  it("hides a stale delivery state when the bridge is lost, waiting or unseen", () => {
    const state = working("d-1");
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "lost", state } }).requestDelivery).toBeNull();
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "waiting", state } }).requestDelivery).toBeNull();
    expect(deriveCallView({ ...LIVE_LOCAL, bridge: { stream: "open", state: null } }).requestDelivery).toBeNull();
    expect(deriveCallView({ ...LIVE_LOCAL, mode: "remote", bridge: null }).requestDelivery).toBeNull();
  });

  it("leaves the call's own status line untouched", () => {
    expect(viewWith(["queued"]).status).toEqual({ text: "Listening", tone: "hearing" });
  });
});

/** A fresh page may report a prior failure without losing its existing Start call action. */
it("regression: reopening the companion page after a silent drop still offers Start call", () => {
  const state: BridgeState = { ...HEALTHY_STATE, call: { phase: "idle", media: null, placement: null, dropped: "connection-lost" } };
  const view = deriveCallView({ ...LIVE_LOCAL, voice: "idle", microphone: "off", bridge: { stream: "open", state } });
  expect(view.screen).toEqual({ kind: "start", label: "Start call", hint: "Your call dropped. The connection was lost. Start a new call here." });
});

/**
 * Regression: the laptop page used to mark itself "ended" when it saw its own call drop, so
 * it showed a notice telling the user to press a Call control the page never mentions, with an
 * icon that looked pressable. The laptop page offers Start call in place instead.
 */
it("regression: a drop the laptop page itself observed offers Start call in place", () => {
  const view = deriveCallView({ ...LIVE_LOCAL, voice: "idle", microphone: "off", page: "ended", endedHow: "ended", dropped: "connection-lost", bridge: null });
  expect(view.screen).toEqual({ kind: "start", label: "Start call", hint: "Your call dropped. The connection was lost. Start a new call here." });
});

it("regression: a drop observed with the page still active also offers Start call in place", () => {
  const view = deriveCallView({ ...LIVE_LOCAL, voice: "idle", microphone: "off", page: "active", dropped: "connection-lost", bridge: null });
  expect(view.screen.kind).toBe("start");
});

it("tells a dropped phone call to obtain a fresh link instead of pressing a missing Call button", () => {
  const view = deriveCallView({ ...LIVE_LOCAL, mode: "remote", voice: "idle", microphone: "off", page: "ended", dropped: "expired", bridge: null, linkSpent: true });
  expect(view.screen).toEqual({ kind: "ended", title: "Your call dropped", detail: "The voice session expired. Ask the laptop for a fresh remote link." });
});

it("keeps call controls visible while media is still live despite a received drop reason", () => {
  const state: BridgeState = { ...HEALTHY_STATE, call: { phase: "idle", media: null, placement: null, dropped: "connection-lost" } };
  const view = deriveCallView({ ...LIVE_LOCAL, dropped: "connection-lost", bridge: { stream: "open", state } });
  expect(view.screen).toEqual({ kind: "call" });
  expect(view.canMute).toBe(true);
  expect(view.canEnd).toBe(true);
});

describe("the page states a failed microphone move in words", () => {
  const live = LIVE_LOCAL;

  it("adds nothing to an ordinary call", () => {
    const view = deriveCallView(live);
    expect(view.nodes[0]).toEqual({ id: "mic", state: "on", muted: false, description: "Microphone: on" });
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("says the call is still on the previous microphone", () => {
    const view = deriveCallView({ ...live, microphoneProblem: "kept-previous" });
    expect(view.nodes[0]?.state).toBe("warning");
    expect(view.status).toEqual({ text: "Microphone: couldn't switch to the new one, still using the previous one", tone: "problem" });
  });

  it("says the user cannot be heard when no microphone could be opened", () => {
    const view = deriveCallView({ ...live, microphoneProblem: "lost" });
    expect(view.nodes[0]?.state).toBe("warning");
    expect(view.status).toEqual({ text: "Microphone: disconnected, and no other could be opened", tone: "problem" });
  });

  it("keeps the muted look on a microphone with a problem", () => {
    const view = deriveCallView({ ...live, muted: true, microphoneProblem: "kept-previous" });
    expect(view.nodes[0]).toMatchObject({ state: "warning", muted: true });
  });
});

/**
 * What the call is doing, on the visualiser and the status line. Expected values follow the call
 * state brief: standby reads "Standby · speak to resume" with dimmed rings; awake with nothing
 * pending reads as today; a request in flight turns the reel; a permission question names that
 * Claude is asking; a pending move to the phone reads "Moving to your phone…" on the laptop page
 * that carries the call, and nowhere else.
 */
describe("deriveCallView call state", () => {
  /** A live local call whose bridge state's call and other fields are patched. */
  function liveWith(call: Partial<BridgeState["call"]>, patch: Partial<BridgeState> = {}, facts: Partial<CallFacts> = {}): CallFacts {
    const state: BridgeState = { ...HEALTHY_STATE, ...patch, call: { ...HEALTHY_STATE.call, ...call } };
    return { ...LIVE_LOCAL, bridge: { stream: "open", state }, ...facts };
  }
  const AWAKE: CallStandby = { enabled: true, paused: false, waitingNotes: 0, savings: null };
  const PAUSED: CallStandby = { ...AWAKE, paused: true };
  const PERMISSION = { id: "p-1", toolName: "Bash", description: "rm -rf build" };

  it("shows standby when the voice model is paused", () => {
    const view = deriveCallView(liveWith({ standby: PAUSED }));
    expect(view.inference).toBe("standby");
    expect(view.activity).toBe("listening");
    expect(view.status).toEqual({ text: "Standby · speak to resume", tone: "standby" });
  });

  it("is back to listening once the voice model resumes", () => {
    const view = deriveCallView(liveWith({ standby: AWAKE }));
    expect(view.inference).toBe("active");
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("reads as active, never standby, when standby is off for the call", () => {
    const view = deriveCallView(liveWith({ standby: { ...AWAKE, enabled: false } }));
    expect(view.inference).toBe("active");
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("keeps a lost microphone ahead of standby, a permission question and a move, since the user cannot be heard", () => {
    const lost = { microphoneProblem: "lost" } as const;
    for (const facts of [
      liveWith({ standby: PAUSED }, {}, lost),
      liveWith({}, { permission: PERMISSION }, lost),
      liveWith({ phoneHandover: "pending" }, {}, lost),
    ]) {
      expect(deriveCallView(facts).status).toEqual({ text: "Microphone: disconnected, and no other could be opened", tone: "problem" });
    }
  });

  it("reads as today when an older bridge reports no standby", () => {
    const view = deriveCallView(LIVE_LOCAL);
    expect(view.inference).toBeNull();
    expect(view.activity).toBe("listening");
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("says it is hearing the user who speaks to wake it", () => {
    expect(deriveCallView(liveWith({ standby: PAUSED }, {}, { speaking: "user" })).status).toEqual({ text: "Hearing you", tone: "hearing" });
  });

  it("keeps muted, a reconnect and a pipeline fault ahead of standby, since each explains the silence better", () => {
    expect(deriveCallView(liveWith({ standby: PAUSED }, {}, { muted: true })).status).toEqual({ text: "Muted", tone: "muted" });
    expect(deriveCallView(liveWith({ standby: PAUSED }, {}, { peer: "unstable" })).status.text).toBe("Reconnecting");
    const lost = liveWith({ standby: PAUSED }, { session: { ...SESSION, reachable: false } });
    expect(deriveCallView(lost).status).toEqual({ text: "Claude session: agentvox, disconnected", tone: "problem" });
  });

  it("bug: a muted page still says a permission question is waiting", () => {
    expect(deriveCallView(liveWith({}, { permission: PERMISSION }, { muted: true })).status).toEqual({ text: "Muted · Claude is asking permission", tone: "attention" });
  });

  it("never shows standby for a call this page does not carry", () => {
    for (const voice of ["idle", "connecting", "closing"] as const) {
      const view = deriveCallView(liveWith({ standby: PAUSED }, {}, { voice }));
      expect(view.inference).toBeNull();
      expect(view.activity).toBeNull();
      expect(view.status.text).not.toContain("Standby");
    }
  });

  it("does not claim standby from a stale state while the laptop is unreachable", () => {
    const state: BridgeState = { ...HEALTHY_STATE, call: { ...HEALTHY_STATE.call, standby: PAUSED } };
    for (const stream of ["lost", "waiting"] as const) {
      const view = deriveCallView({ ...LIVE_LOCAL, bridge: { stream, state } });
      expect(view.inference).toBeNull();
      expect(view.status.text).not.toContain("Standby");
    }
  });

  it("shows standby on the phone that carries the call too", () => {
    const view = deriveCallView(liveWith({ media: "phone", standby: PAUSED }, {}, { mode: "remote" }));
    expect(view.status).toEqual({ text: "Standby · speak to resume", tone: "standby" });
  });

  it("marks Claude working while a spoken request is in flight, and counts the queue on the delivery line", () => {
    const view = deriveCallView(liveWith({}, {
      agent: { requests: [{ id: "r-1", delivery: "taken-up" }, { id: "r-2", delivery: "queued" }, { id: "r-3", delivery: "queued" }], lastEnded: null },
    }));
    expect(view.activity).toBe("working");
    expect(view.claudeWorking).toBe(true);
    expect(view.requestDelivery).toEqual({ tone: "working", text: "Claude is working · 2 more queued" });
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
  });

  it("does not show the phone's call state on a laptop page whose media has not yet closed after a move (review: standby not tied to this page's call)", () => {
    const moved = liveWith({ media: "phone", standby: PAUSED }, { permission: PERMISSION });
    const view = deriveCallView(moved);
    expect(view.inference).toBeNull();
    expect(view.activity).toBe("listening");
    expect(view.status).toEqual({ text: "Listening", tone: "hearing" });
    // Nor a laptop call's state on the phone copy.
    const phone = deriveCallView(liveWith({ media: "laptop", standby: PAUSED }, {}, { mode: "remote" }));
    expect(phone.inference).toBeNull();
  });

  it("shows standby and Claude working together: the voice model sleeps while Claude works", () => {
    const view = deriveCallView(liveWith({ standby: PAUSED }, { agent: { requests: [{ id: "r-1", delivery: "taken-up" }], lastEnded: null } }));
    expect(view.inference).toBe("standby");
    expect(view.activity).toBe("working");
    expect(view.claudeWorking).toBe(true);
    expect(view.status.text).toBe("Standby · speak to resume");
  });

  it("names a permission question without its command, ahead of work and standby", () => {
    const view = deriveCallView(liveWith({ standby: PAUSED }, { permission: PERMISSION, agent: { requests: [{ id: "r-1", delivery: "taken-up" }], lastEnded: null } }));
    expect(view.activity).toBe("permission");
    expect(view.status).toEqual({ text: "Claude is asking permission", tone: "attention" });
    expect(JSON.stringify(view)).not.toContain("rm -rf");
    expect(view.claudeWorking).toBe(false);
  });

  it("shows the move to the phone on the laptop page that carries the call", () => {
    const view = deriveCallView(liveWith({ phoneHandover: "pending" }));
    expect(view.activity).toBe("moving");
    expect(view.status).toEqual({ text: "Moving to your phone…", tone: "pending" });
  });

  it("regression: a move to the phone does not hide a permission question waiting for an answer", () => {
    const view = deriveCallView(liveWith({ phoneHandover: "pending" }, { permission: PERMISSION }));
    expect(view.activity).toBe("permission");
    expect(view.status).toEqual({ text: "Claude is asking permission", tone: "attention" });
  });

  it("shows no move on a laptop tab that does not carry the call, or on the phone", () => {
    for (const voice of ["idle", "connecting"] as const) {
      const view = deriveCallView(liveWith({ phoneHandover: "pending" }, {}, { voice }));
      expect(view.activity).toBeNull();
      expect(view.status.text).not.toContain("phone");
    }
    expect(deriveCallView(liveWith({ phoneHandover: "pending" }, {}, { mode: "remote" })).activity).toBe("listening");
    // Once the phone holds the call there is nothing left to move.
    expect(deriveCallView(liveWith({ media: "phone", phoneHandover: "pending" })).activity).toBe("listening");
  });

  it("lets the model's own voice win over every call state", () => {
    const view = deriveCallView(liveWith({ phoneHandover: "pending", standby: PAUSED }, { permission: PERMISSION }, { speaking: "assistant" }));
    expect(view.status).toEqual({ text: "Replying", tone: "replying" });
  });
});
