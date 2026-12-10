/**
 * The surface command dispatcher: the role's allow list, the secret-result rule for stored
 * transports, argument validation, idempotency by (surface id, command id) under one bound, the
 * ack read after the handler applied the command, and events that never carry arguments or
 * results.
 *
 * Expected values follow the architecture design's "Commands" section and the plan's Task 9
 * (including review focus 2: no SDP or link in an event), written by hand.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-02-architecture-design.md ("Commands", "Envelopes")
 * @see ../../../../docs/plans/2026-11-02-architecture-plan.md (Task 9, review focus 2)
 */
import type { CommandName, SurfaceIdentity } from "@agtvox/contracts";
import { describe, expect, it } from "vitest";
import { SECRET_RESULT_COMMANDS, SELF_RECORDING_COMMANDS, SURFACE_ALLOW_LIST } from "../../src/bridge/allow-list.js";
import { CommandDispatcher, CommandRefusal, type CommandHandlers } from "../../src/bridge/commands.js";
import type { EmitInput, EventKind, EventSink } from "../../src/observability/events.js";

const PAGE: SurfaceIdentity = { host: "page", role: "media", id: "p1" };
const BAND: SurfaceIdentity = { host: "claude-code", role: "control", id: "band-1" };
const HERDR: SurfaceIdentity = { host: "herdr", role: "control", id: "panel-1" };
const LAUNCHER: SurfaceIdentity = { host: "cli", role: "launcher", id: "start-1" };

/** A promise whose settlement the test controls. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Handlers that count their calls and answer with fixed, fake results. */
function fakeHandlers(overrides: Partial<CommandHandlers> = {}): {
  handlers: CommandHandlers;
  calls: Record<CommandName, number>;
} {
  const calls: Record<CommandName, number> = {
    "call.start": 0,
    "call.setMuted": 0,
    "call.reportMicrophone": 0,
    "call.hangUp": 0,
    "conversation.end": 0,
    "remoteLink.mint": 0,
    "remoteLink.mintForSession": 0,
    "remoteLink.cancel": 0,
    "page.focus": 0,
    "call.reportPeer": 0,
    "session.bind": 0,
    "call.place": 0,
  };
  const base: CommandHandlers = {
    "remoteLink.mintForSession": () => Promise.resolve({ id: "m-session", link: "https://example.invalid/#synthetic-link", expiresAt: "2026-11-14T11:15:00.000Z" }),
    "remoteLink.cancel": () => Promise.resolve(undefined),
    "call.start": () => Promise.resolve({ sdpAnswer: "v=0 answer" }),
    "call.setMuted": () => Promise.resolve(undefined),
    "call.reportMicrophone": () => Promise.resolve(undefined),
    "call.hangUp": () => Promise.resolve(undefined),
    "conversation.end": () => Promise.resolve(undefined),
    "remoteLink.mint": () =>
      Promise.resolve({ id: "m1", link: "https://b.example/p#m=key-not-real", expiresAt: "2026-11-02T19:16:13.412Z" }),
    "page.focus": () => Promise.resolve({ focused: true }),
    "call.reportPeer": () => Promise.resolve({ outcome: "logged" as const }),
    "session.bind": () => Promise.resolve(undefined),
    "call.place": () => Promise.resolve({ outcome: "here" }),
  };
  const merged = { ...base, ...overrides };
  const handlers: CommandHandlers = {
    "remoteLink.mintForSession": (s, a) => {
      calls["remoteLink.mintForSession"] += 1;
      return merged["remoteLink.mintForSession"](s, a);
    },
    "remoteLink.cancel": (s, a) => {
      calls["remoteLink.cancel"] += 1;
      return merged["remoteLink.cancel"](s, a);
    },
    "call.start": (s, a) => {
      calls["call.start"] += 1;
      return merged["call.start"](s, a);
    },
    "call.setMuted": (s, a) => {
      calls["call.setMuted"] += 1;
      return merged["call.setMuted"](s, a);
    },
    "call.reportMicrophone": (s, a) => {
      calls["call.reportMicrophone"] += 1;
      return merged["call.reportMicrophone"](s, a);
    },
    "call.hangUp": (s, a) => {
      calls["call.hangUp"] += 1;
      return merged["call.hangUp"](s, a);
    },
    "conversation.end": (s, a) => {
      calls["conversation.end"] += 1;
      return merged["conversation.end"](s, a);
    },
    "remoteLink.mint": (s, a) => {
      calls["remoteLink.mint"] += 1;
      return merged["remoteLink.mint"](s, a);
    },
    "page.focus": (s, a) => {
      calls["page.focus"] += 1;
      return merged["page.focus"](s, a);
    },
    "call.reportPeer": (s, a) => {
      calls["call.reportPeer"] += 1;
      return merged["call.reportPeer"](s, a);
    },
    "session.bind": (s, a) => {
      calls["session.bind"] += 1;
      return merged["session.bind"](s, a);
    },
    "call.place": (s, a) => {
      calls["call.place"] += 1;
      return merged["call.place"](s, a);
    },
  };
  return { handlers, calls };
}

/** An event sink that keeps what it is given. */
function recordingSink(): { emit: EventSink; events: EmitInput<EventKind>[] } {
  const events: EmitInput<EventKind>[] = [];
  const emit: EventSink = (event) => {
    events.push(event);
  };
  return { emit, events };
}

describe("SURFACE_ALLOW_LIST", () => {
  it("gives each role the design's commands", () => {
    expect([...SURFACE_ALLOW_LIST.media].sort()).toEqual(
      [
        "call.hangUp",
        "call.reportMicrophone",
        "call.setMuted",
        "call.start",
        "conversation.end",
        "call.reportPeer",
        "page.focus",
        "remoteLink.mint",
        "session.bind",
      ].sort(),
    );
    expect([...SURFACE_ALLOW_LIST["remote-media"]].sort()).toEqual(
      ["call.hangUp", "call.reportMicrophone", "call.setMuted", "conversation.end"].sort(),
    );
    // The band places a call from its session; session.bind stays only for older bands.
    expect([...SURFACE_ALLOW_LIST.control].sort()).toEqual(
      ["call.hangUp", "call.place", "call.setMuted", "page.focus", "session.bind", "remoteLink.cancel", "remoteLink.mintForSession"].sort(),
    );
    // Only the launcher uses the unscoped terminal mint; session commands use their own capability.
    expect([...SURFACE_ALLOW_LIST.launcher].sort()).toEqual(
      ["call.hangUp", "page.focus", "remoteLink.mint", "session.bind"].sort(),
    );
  });

  it("marks the commands whose result carries a secret", () => {
    expect([...SECRET_RESULT_COMMANDS].sort()).toEqual(["call.start", "remoteLink.mint", "remoteLink.mintForSession"]);
  });
});

describe("CommandDispatcher: session.bind", () => {
  const args = { sessionId: "s-new" };

  it.each([
    ["media", PAGE],
    ["control", BAND],
    ["launcher", LAUNCHER],
  ])("lets a %s surface bind a session", async (_role, surface) => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 3 });
    const answer = await dispatcher.dispatch(surface, { id: "c1", name: "session.bind", args }, "connection");
    expect(answer).toEqual({ type: "ack", commandId: "c1", rev: 3 });
    expect(calls["session.bind"]).toBe(1);
  });

  it("refuses the phone (remote-media) as not-allowed, without calling the handler", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const phone: SurfaceIdentity = { host: "phone", role: "remote-media", id: "phone-1" };
    const answer = await dispatcher.dispatch(phone, { id: "c1", name: "session.bind", args }, "connection");
    expect(answer).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["session.bind"]).toBe(0);
  });

  it("is allowed on a stored transport, since its result is not a secret", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1 });
    const answer = await dispatcher.dispatch(BAND, { id: "c1", name: "session.bind", args }, "stored");
    expect(answer).toMatchObject({ type: "ack" });
    expect(calls["session.bind"]).toBe(1);
  });

  it("rejects an empty session id as invalid-args", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(BAND, { id: "c1", name: "session.bind", args: { sessionId: " " } }, "connection");
    expect(answer).toMatchObject({ type: "rejected", reason: "invalid-args" });
    expect(calls["session.bind"]).toBe(0);
  });

  it("keeps launcher's remoteLink.mint allowed alongside session.bind", () => {
    expect(SURFACE_ALLOW_LIST.launcher).toContain("remoteLink.mint");
  });
});

describe("CommandDispatcher", () => {
  it("rejects an unknown command name without calling a handler", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(PAGE, { id: "c1", name: "nope", args: {} }, "connection");
    expect(answer).toMatchObject({ type: "rejected", commandId: "c1", reason: "unknown-command" });
    expect(Object.values(calls).every((n) => n === 0)).toBe(true);
  });

  it("rejects remoteLink.mint from a control surface as not-allowed", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(BAND, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    expect(answer).toMatchObject({ type: "rejected", commandId: "c1", reason: "not-allowed" });
    expect(calls["remoteLink.mint"]).toBe(0);
  });

  it("lets a launcher mint a remote link over a connection transport, as vox link does", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 3 });
    const answer = await dispatcher.dispatch(LAUNCHER, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    expect(answer).toEqual({
      type: "ack",
      commandId: "c1",
      rev: 3,
      result: { id: "m1", link: "https://b.example/p#m=key-not-real", expiresAt: "2026-11-02T19:16:13.412Z" },
    });
    expect(calls["remoteLink.mint"]).toBe(1);
  });

  it("still refuses a launcher's remoteLink.mint on a stored transport, since the link is a secret", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(LAUNCHER, { id: "c1", name: "remoteLink.mint", args: {} }, "stored");
    expect(answer).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["remoteLink.mint"]).toBe(0);
  });

  it("rejects remoteLink.mint from the phone (remote-media) as not-allowed", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const phone: SurfaceIdentity = { host: "phone", role: "remote-media", id: "phone-1" };
    const answer = await dispatcher.dispatch(phone, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    expect(answer).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["remoteLink.mint"]).toBe(0);
  });

  it("rejects call.setMuted from a launcher as not-allowed", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(
      LAUNCHER,
      { id: "c1", name: "call.setMuted", args: { muted: true } },
      "connection",
    );
    expect(answer).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["call.setMuted"]).toBe(0);
  });

  it("answers two hosts with one role the same way, since the role is what counts", async () => {
    const { handlers } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 7 });
    const fromBand = await dispatcher.dispatch(BAND, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    const fromHerdr = await dispatcher.dispatch(HERDR, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    expect(fromHerdr).toEqual(fromBand);
    const muteFromBand = await dispatcher.dispatch(
      BAND,
      { id: "c2", name: "call.setMuted", args: { muted: true } },
      "connection",
    );
    const muteFromHerdr = await dispatcher.dispatch(
      HERDR,
      { id: "c2", name: "call.setMuted", args: { muted: true } },
      "connection",
    );
    expect(muteFromBand).toEqual({ type: "ack", commandId: "c2", rev: 7 });
    expect(muteFromHerdr).toEqual(muteFromBand);
  });

  it("refuses a secret-result command over a stored transport, whatever the role allows", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const stored = await dispatcher.dispatch(PAGE, { id: "c1", name: "remoteLink.mint", args: {} }, "stored");
    expect(stored).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["remoteLink.mint"]).toBe(0);
    const start = await dispatcher.dispatch(
      PAGE,
      { id: "c2", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\n" } },
      "stored",
    );
    expect(start).toMatchObject({ type: "rejected", reason: "not-allowed" });
    const connection = await dispatcher.dispatch(PAGE, { id: "c3", name: "remoteLink.mint", args: {} }, "connection");
    expect(connection).toMatchObject({ type: "ack", commandId: "c3" });
    expect(calls["remoteLink.mint"]).toBe(1);
  });

  it("lets a stored transport carry a command whose result holds no secret", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 2 });
    const answer = await dispatcher.dispatch(PAGE, { id: "c1", name: "call.setMuted", args: { muted: true } }, "stored");
    expect(answer).toEqual({ type: "ack", commandId: "c1", rev: 2 });
    expect(calls["call.setMuted"]).toBe(1);
  });

  it("rejects call.setMuted with { muted: 1 } as invalid-args", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(PAGE, { id: "c1", name: "call.setMuted", args: { muted: 1 } }, "connection");
    expect(answer).toMatchObject({ type: "rejected", commandId: "c1", reason: "invalid-args" });
    expect(calls["call.setMuted"]).toBe(0);
  });

  it("passes a handler's CommandRefusal through as its reason and message", async () => {
    const { handlers } = fakeHandlers({
      "call.hangUp": () => Promise.reject(new CommandRefusal("not-allowed-now", "no call is up")),
    });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(PAGE, { id: "c1", name: "call.hangUp", args: {} }, "connection");
    expect(answer).toEqual({ type: "rejected", commandId: "c1", reason: "not-allowed-now", message: "no call is up" });
  });

  it("turns any other handler error into failed, with its message", async () => {
    const { handlers } = fakeHandlers({ "page.focus": () => Promise.reject(new Error("osascript exited 1")) });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const answer = await dispatcher.dispatch(PAGE, { id: "c1", name: "page.focus", args: {} }, "connection");
    expect(answer).toEqual({ type: "rejected", commandId: "c1", reason: "failed", message: "osascript exited 1" });
  });

  it("acks with the rev read after the handler resolved, and a result only when the command has one", async () => {
    let rev = 4;
    const { handlers } = fakeHandlers({
      "call.setMuted": () => {
        rev = 5;
        return Promise.resolve(undefined);
      },
      "page.focus": () => {
        rev = 6;
        return Promise.resolve({ focused: false });
      },
    });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => rev });
    const mute = await dispatcher.dispatch(PAGE, { id: "c1", name: "call.setMuted", args: { muted: true } }, "connection");
    expect(mute).toEqual({ type: "ack", commandId: "c1", rev: 5 });
    expect(Object.hasOwn(mute, "result")).toBe(false);
    const focus = await dispatcher.dispatch(PAGE, { id: "c2", name: "page.focus", args: {} }, "connection");
    expect(focus).toEqual({ type: "ack", commandId: "c2", rev: 6, result: { focused: false } });
  });

  it("hands the handler the validated arguments and the sending surface", async () => {
    const seen: unknown[] = [];
    const { handlers } = fakeHandlers({
      "call.start": (surface, args) => {
        seen.push(surface, args);
        return Promise.resolve({ sdpAnswer: "v=0 answer" });
      },
    });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    await dispatcher.dispatch(
      PAGE,
      { id: "c1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\n", user: " Ada " } },
      "connection",
    );
    expect(seen).toEqual([PAGE, { bindingGeneration: null, sdpOffer: "v=0\r\n", user: "Ada" }]);
  });

  it("runs a repeated (surface, command id) once, even while the first is running, and answers both alike", async () => {
    const gate = deferred<undefined>();
    const { handlers, calls } = fakeHandlers({ "call.setMuted": () => gate.promise });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 3 });
    const command = { id: "c1", name: "call.setMuted", args: { muted: true } };
    const first = dispatcher.dispatch(PAGE, command, "connection");
    const second = dispatcher.dispatch(PAGE, command, "connection");
    gate.resolve(undefined);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ type: "ack", commandId: "c1", rev: 3 });
    expect(b).toEqual(a);
    const third = await dispatcher.dispatch(PAGE, command, "connection");
    expect(third).toEqual(a);
    expect(calls["call.setMuted"]).toBe(1);
  });

  it("runs the same command id again when it comes from another surface id", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    const command = { id: "c1", name: "call.setMuted", args: { muted: true } };
    await dispatcher.dispatch(PAGE, command, "connection");
    await dispatcher.dispatch({ ...PAGE, id: "p2" }, command, "connection");
    expect(calls["call.setMuted"]).toBe(2);
  });

  it("keeps one bound for all surfaces: with room for 3, a fourth pair evicts the oldest", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, rememberCommands: 3 });
    const mute = (id: string): { id: string; name: string; args: unknown } => ({
      id,
      name: "call.setMuted",
      args: { muted: true },
    });
    await dispatcher.dispatch({ ...PAGE, id: "s1" }, mute("c1"), "connection");
    await dispatcher.dispatch({ ...PAGE, id: "s2" }, mute("c1"), "connection");
    await dispatcher.dispatch({ ...PAGE, id: "s3" }, mute("c1"), "connection");
    await dispatcher.dispatch({ ...PAGE, id: "s1" }, mute("c2"), "connection");
    expect(calls["call.setMuted"]).toBe(4);
    // s2/c1 and s3/c1 and s1/c2 are remembered; s1/c1 was evicted and runs again.
    await dispatcher.dispatch({ ...PAGE, id: "s3" }, mute("c1"), "connection");
    expect(calls["call.setMuted"]).toBe(4);
    await dispatcher.dispatch({ ...PAGE, id: "s1" }, mute("c1"), "connection");
    expect(calls["call.setMuted"]).toBe(5);
  });

  it("does not run a pending call.start twice when completed commands fill the cache", async () => {
    const gate = deferred<{ sdpAnswer: string }>();
    const { handlers, calls } = fakeHandlers({ "call.start": () => gate.promise });
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 3, rememberCommands: 2 });
    const start = { id: "start", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\n" } };
    const first = dispatcher.dispatch(PAGE, start, "connection");
    for (const id of ["m1", "m2", "m3"]) {
      const answer = await dispatcher.dispatch(PAGE, { id, name: "call.setMuted", args: { muted: true } }, "connection");
      expect(answer).toEqual({ type: "ack", commandId: id, rev: 3 });
    }

    const retry = dispatcher.dispatch(PAGE, start, "connection");
    gate.resolve({ sdpAnswer: "v=0 answer" });
    const [original, replay] = await Promise.all([first, retry]);
    expect(original).toEqual({ type: "ack", commandId: "start", rev: 3, result: { sdpAnswer: "v=0 answer" } });
    expect(replay).toEqual(original);
    expect(calls["call.start"]).toBe(1);
  });

  it("logs and declines new work when every slot is pending, then admits the same id once a slot settles", async () => {
    const gate = deferred<undefined>();
    const { handlers, calls } = fakeHandlers({ "call.setMuted": () => gate.promise });
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 3, emit, rememberCommands: 1 });
    const mute = { id: "mute", name: "call.setMuted", args: { muted: true } };
    const focus = { id: "focus", name: "page.focus", args: {} };
    const first = dispatcher.dispatch(PAGE, mute, "connection");
    const answer = await dispatcher.dispatch(PAGE, focus, "connection");

    expect(answer).toMatchObject({ type: "rejected", commandId: "focus", reason: "unavailable" });
    expect(calls["page.focus"]).toBe(0);
    expect(events.filter((event) => event.ids?.command === "focus")).toMatchObject([
      { kind: "surface.rejected", ids: { surface: "p1", command: "focus" }, data: { name: "page.focus", reason: "unavailable" } },
    ]);

    const retry = dispatcher.dispatch(PAGE, mute, "connection");
    gate.resolve(undefined);
    expect(await first).toEqual({ type: "ack", commandId: "mute", rev: 3 });
    expect(await retry).toEqual({ type: "ack", commandId: "mute", rev: 3 });
    expect(calls["call.setMuted"]).toBe(1);
    expect(await dispatcher.dispatch(PAGE, focus, "connection")).toEqual({
      type: "ack", commandId: "focus", rev: 3, result: { focused: true },
    });
    expect(calls["page.focus"]).toBe(1);
  });

  it("does not confuse surface and command ids that join to the same text", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0 });
    await dispatcher.dispatch({ ...PAGE, id: "a:b" }, { id: "c", name: "page.focus", args: {} }, "connection");
    await dispatcher.dispatch({ ...PAGE, id: "a" }, { id: "b:c", name: "page.focus", args: {} }, "connection");
    expect(calls["page.focus"]).toBe(2);
  });

  it("emits surface.command and surface.ack, with surface and command ids", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 9, emit });
    await dispatcher.dispatch(PAGE, { id: "c1", name: "call.setMuted", args: { muted: true } }, "connection");
    expect(events.map((e) => [e.src, e.kind, e.data, e.ids])).toEqual([
      ["surface", "surface.command", { name: "call.setMuted" }, { surface: "p1", command: "c1" }],
      ["surface", "surface.ack", { name: "call.setMuted", rev: 9 }, { surface: "p1", command: "c1" }],
    ]);
  });

  it("emits surface.rejected with the reason", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, emit });
    await dispatcher.dispatch(BAND, { id: "c1", name: "remoteLink.mint", args: {} }, "connection");
    expect(events.map((e) => [e.kind, e.data, e.ids])).toEqual([
      ["surface.command", { name: "remoteLink.mint" }, { surface: "band-1", command: "c1" }],
      ["surface.rejected", { name: "remoteLink.mint", reason: "not-allowed" }, { surface: "band-1", command: "c1" }],
    ]);
  });

  it("emits nothing more for a repeated command id", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, emit });
    const command = { id: "c1", name: "page.focus", args: {} };
    await dispatcher.dispatch(PAGE, command, "connection");
    await dispatcher.dispatch(PAGE, command, "connection");
    expect(events.map((e) => e.kind)).toEqual(["surface.command", "surface.ack"]);
  });

  it("review focus 2: no event carries an SDP offer, an SDP answer or a minted link", async () => {
    const { handlers } = fakeHandlers({
      "call.start": () => Promise.resolve({ sdpAnswer: "v=0 answer" }),
      "remoteLink.mint": () =>
        Promise.resolve({ id: "m1", link: "https://b.example/p#m=key-not-real", expiresAt: "2026-11-02T19:16:13.412Z" }),
    });
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1, emit });
    const start = await dispatcher.dispatch(
      PAGE,
      { id: "c1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\nsecret-sdp" } },
      "connection",
    );
    const mint = await dispatcher.dispatch(PAGE, { id: "c2", name: "remoteLink.mint", args: {} }, "connection");
    // The sender does get the results; they just never reach an event.
    expect(start).toMatchObject({ type: "ack", result: { sdpAnswer: "v=0 answer" } });
    expect(mint).toMatchObject({ type: "ack", result: { link: "https://b.example/p#m=key-not-real" } });
    expect(events.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("secret-sdp");
    expect(serialized).not.toContain("v=0 answer");
    expect(serialized).not.toContain("key-not-real");
  });

  it("review focus 2: an invalid argument's value does not reach an event either", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1, emit });
    await dispatcher.dispatch(
      PAGE,
      { id: "c1", name: "call.start", args: { bindingGeneration: null, sdpOffer: "v=0\r\nsecret-sdp", extra: "secret-extra" } },
      "connection",
    );
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("secret-sdp");
    expect(serialized).not.toContain("secret-extra");
  });
});

/** E8 cancellation is an ID-targeted control action, with ordinary deduplication and revision ack. */
describe("remoteLink.cancel", () => {
  it("dispatches the displayed public ID once and acknowledges the applied revision", async () => {
    const ids: string[] = [];
    const { handlers } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers: { ...handlers, "remoteLink.cancel": (_s, args) => {
      ids.push(args.id); return Promise.resolve(undefined);
    } }, currentRev: () => 17 });
    const command = { id: "cancel-1", name: "remoteLink.cancel", args: { id: "mailbox-a" } };
    const first = await dispatcher.dispatch(BAND, command, "stored");
    expect(first).toEqual({ type: "ack", commandId: "cancel-1", rev: 17 });
    expect(await dispatcher.dispatch(BAND, command, "stored")).toEqual(first);
    expect(ids).toEqual(["mailbox-a"]);
  });
  it.each([PAGE, LAUNCHER, { host: "phone", role: "remote-media", id: "phone" } as const])("refuses other roles: %j", async (surface) => {
    const { handlers } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1 });
    expect(await dispatcher.dispatch(surface, { id: "c", name: "remoteLink.cancel", args: { id: "a" } }, "connection"))
      .toMatchObject({ type: "rejected", reason: "not-allowed" });
  });
  it.each([{}, { id: "" }, { id: 5 }, { id: "a", key: "secret" }, { id: "a", link: "url" }])("rejects invalid or secret-bearing arguments %j", async (args) => {
    const { handlers } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1 });
    expect(await dispatcher.dispatch(BAND, { id: "c", name: "remoteLink.cancel", args }, "connection"))
      .toMatchObject({ type: "rejected", reason: "invalid-args" });
  });
});

describe("SELF_RECORDING_COMMANDS", () => {
  // These commands' handlers write their own bounded record, so the dispatcher adds no
  // `surface.command` / `surface.ack` line for an applied run, but still logs a refusal.
  const REPORT_ARGS = { connection: "connected", ice: "connected" };

  it("lists call.reportPeer", () => {
    expect(SELF_RECORDING_COMMANDS).toEqual(["call.reportPeer"]);
  });

  it("logs no command or ack line for an applied call.reportPeer", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, emit });
    const answer = await dispatcher.dispatch(PAGE, { id: "r1", name: "call.reportPeer", args: REPORT_ARGS }, "connection");
    expect(answer.type).toBe("ack");
    expect(events).toEqual([]);
  });

  it("still logs a refused call.reportPeer", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, emit });
    await dispatcher.dispatch(BAND, { id: "r2", name: "call.reportPeer", args: REPORT_ARGS }, "connection");
    await dispatcher.dispatch(PAGE, { id: "r3", name: "call.reportPeer", args: { connection: "melting", ice: "connected" } }, "connection");
    expect(events.map((event) => event.kind)).toEqual(["surface.rejected", "surface.rejected"]);
  });

  it("logs a command and an ack line for every other command", async () => {
    const { handlers } = fakeHandlers();
    const { emit, events } = recordingSink();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 0, emit });
    await dispatcher.dispatch(PAGE, { id: "h1", name: "call.hangUp", args: {} }, "connection");
    expect(events.map((event) => event.kind)).toEqual(["surface.command", "surface.ack"]);
  });
});


describe("CommandDispatcher: session-command phone invitation", () => {
  it("answers a control caller on its own connection", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1 });
    const result = await dispatcher.dispatch(BAND,
      { id: "user-link", name: "remoteLink.mintForSession", args: { sessionId: "session-here" } }, "connection");
    expect(result).toMatchObject({ type: "ack", result: { id: "m-session" } });
    expect(calls["remoteLink.mintForSession"]).toBe(1);
  });

  it("refuses stored transport before calling the mint handler", async () => {
    const { handlers, calls } = fakeHandlers();
    const dispatcher = new CommandDispatcher({ handlers, currentRev: () => 1 });
    const result = await dispatcher.dispatch(BAND,
      { id: "user-link", name: "remoteLink.mintForSession", args: { sessionId: "session-here" } }, "stored");
    expect(result).toMatchObject({ type: "rejected", reason: "not-allowed" });
    expect(calls["remoteLink.mintForSession"]).toBe(0);
  });
});
