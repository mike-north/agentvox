/**
 * The one Call action: the band's Call (and Call here, and the question's Yes) and `/agentvox:vox`
 * run the same path. Expected behavior, from the one-call-action brief:
 *
 * | Situation               | Result                                         |
 * | ----------------------- | ---------------------------------------------- |
 * | No bridge               | Start it, bind, open the page, start the call  |
 * | Bridge up, no call      | Bind, open or raise the page, start the call   |
 * | Call on this session    | Raise the page                                 |
 * | Call on another session | Ask whether to hang up there and call here     |
 *
 * The bridge decides atomically through `call.place` (answered on the request); the band only
 * carries out the answer. Binding happens only on a press or `/agentvox:vox`: no tick, poll, state
 * change or session change sends `call.place`, and nothing sends `session.bind`. `/agentvox:vox` is
 * answered by the hooks module itself, so it spends no model turn.
 *
 * @see ../../../packages/contracts/src/surface-commands.ts (`call.place`)
 * @see ../scripts/start-bridge.sh
 */
import { expect, mock, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { idleState, liveState, standIn, type Engine, type Posted } from "./testing/fake-bridge";

const SURFACES = ["terminal", "desktop"] as const;
const HERE = "sess-here";
const ELSEWHERE = "sess-elsewhere";
const PAGE = "http://127.0.0.1:7331/";

const BAND = {
  plugin: "agentvox",
  component: "AbovePrompt",
  requestId: "above-prompt",
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

function status(engine: Engine): VoiceStatus | null {
  return engine.stored("status") as VoiceStatus | null;
}

function places(engine: Engine): Posted[] {
  return engine.bridge.commands().filter((posted) => posted.command.name === "call.place");
}

/** Answers `call.place` with `result`, and `page.focus` as finding a tab when `focused`. */
function answers(engine: Engine, result: unknown, focused = false): void {
  engine.bridge.respond = (posted) => ({
    type: "ack",
    commandId: posted.command.id,
    rev: engine.bridge.rev,
    result: posted.command.name === "call.place" ? result : { focused },
  });
}

/** Runs `/agentvox:vox` as the person types it; resolves the line it printed. */
async function voxVoice($: Parameters<Parameters<typeof test>[1]>[0]): Promise<string | undefined> {
  const { text } = await $.command.run({
    command: "agentvox:vox",
    args: "",
    origin: { kind: "composer" },
    presentation: "full",
  } as never);
  return text;
}

test("a model invocation rings once through the hook and never runs the replacement flow", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  const result = await $.command.run({
    command: "agentvox:vox", args: "", origin: { kind: "model" }, presentation: "full",
  } as never);
  expect(result.text).toBe("Ringing. Press Start call.");
  expect(engine.bridge.hits.filter((hit) => hit.path === "/api/tools/ring").map((hit) => hit.body)).toEqual([{ sessionId: HERE }]);
  expect(places(engine)).toEqual([]);
});

test("a model invocation rejects a ring answer with no disposition", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.bridge.ringAnswer = { message: "Ringing. Press Start call." };
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  const result = await $.command.run({
    command: "agentvox:vox", args: "", origin: { kind: "model" }, presentation: "full",
  } as never);
  expect(result.text).toBe("Can't ring: Agent Vox gave an invalid answer.");
  expect(places(engine)).toEqual([]);
});

test("an unbound band reports its expired ring to the originating session", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const idle = idleState(null);
  const engine = standIn(on, HERE, {
    ...idle, call: { ...idle.call, placement: { id: "ended-ring", status: "lapsed", sessionId: HERE } },
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(status(engine)).toMatchObject({ boundHere: false, call: "lapsed" });
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect((await ui.findAll({ type: "Text" })).map((node) => node.text)).toContain("The ring expired. Press Call to start a new call.");
  await ui.unmount();
});

test("never opens a page when the socket's bridge reports its TCP port is occupied", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, { ...idleState(null), tcp: "port-in-use" } as ReturnType<typeof idleState>);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  answers(engine, { outcome: "placing", call: "call-1" });
  const result = await voxVoice($);
  expect(result).toMatch(/port.*in use/i);
  expect(engine.processes.some((argv) => argv[0] === "open")).toBe(false);
  expect(engine.bridge.commands().some((posted) => posted.command.name === "page.focus")).toBe(false);
});

test("registers the global /vox command and places a call without a model turn", async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  const registered: string[] = [];
  on("command.register", (_, event) => {
    registered.push(event.name);
    return { value: { command: event.name } };
  });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registered).toContain("vox");
  await $.command.run({ command: "vox", args: "", origin: { kind: "composer" }, presentation: "full" } as never);
  expect(places(engine)).toHaveLength(1);
});

test("a refused /vox registration leaves the other command alone and the qualified command usable", async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  on("command.register", () => ({ deny: "name already in use" }));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await $.command.run({ command: "vox", args: "", origin: { kind: "composer" }, presentation: "full" } as never);
  expect(places(engine)).toHaveLength(0);
  await voxVoice($);
  expect(places(engine)).toHaveLength(1);
});

for (const surface of SURFACES) {
  const start = { cwd: "/repo", surface, isInteractive: true } as const;

  test(`only a press or /agentvox:vox sends call.place, and nothing sends session.bind (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, "sess-first", idleState(null));
    await $.session.start(start);
    // Ticks, state changes and session changes: none of them places a call or binds.
    for (let second = 0; second < 6; second += 1) await clock.advance(1000);
    engine.bridge.change({ call: { phase: "connecting", media: "laptop", placement: null } });
    engine.sessionId = HERE;
    for (let second = 0; second < 6; second += 1) await clock.advance(1000);
    engine.bridge.change({ call: { phase: "idle", media: null, placement: null } });
    for (let second = 0; second < 6; second += 1) await clock.advance(1000);
    expect(engine.bridge.commands()).toEqual([]);

    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "call" });
    await ui.unmount();
    await voxVoice($);

    const placed = places(engine);
    expect(placed.length).toBe(2);
    for (const posted of placed) {
      expect(posted.command).toEqual({
        type: "command",
        id: posted.command.id,
        name: "call.place",
        args: { sessionId: HERE },
      });
      // Answered on the request: what the press does next depends on the answer.
      expect(posted.answer).toBeUndefined();
    }
    expect(engine.bridge.commands().map((c) => c.command.name)).not.toContain("session.bind");
  });

  test(`with Agent Vox up and no call, Call places the call and opens the page when no tab holds it (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(null));
    await $.session.start(start);
    await clock.settle();
    answers(engine, { outcome: "placing", call: "call-1" });
    const text = await voxVoice($);
    expect(text).toBe("Starting the call from this session.");
    expect(engine.bridge.commands().map((c) => c.command.name)).toEqual([
      "call.place",
      "page.focus",
    ]);
    // The page opens without autostart: the placement is what starts its call.
    expect(engine.processes).toEqual([["open", PAGE]]);
    expect(status(engine)?.calling).toBeNull();
    expect(status(engine)?.callError).toBeNull();
  });

  test(`with a page already open, Call raises its tab and opens nothing (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, { outcome: "placing", call: "call-1" }, true);
    await voxVoice($);
    expect(engine.processes).toEqual([]);
  });

  test(`a call already on this session just raises the page (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(HERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, { outcome: "here" }, true);
    expect(await voxVoice($)).toBe("The call is already on this session; the page is in front.");
    expect(engine.bridge.commands().map((c) => c.command.name)).toEqual([
      "call.place",
      "page.focus",
    ]);
    expect(engine.processes).toEqual([]);
  });

  test(`a call on another session is asked about, never moved, and Yes hangs it up by its id (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(ELSEWHERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, {
      outcome: "busy",
      call: "call-7",
      starting: false,
      media: "laptop",
      session: { label: "other-repo" },
    });

    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "call" });
    await ui.unmount();
    // Nothing else was sent: the bridge changed nothing, and the band opened no page.
    expect(engine.bridge.commands().map((c) => c.command.name)).toEqual(["call.place"]);
    expect(engine.processes).toEqual([]);
    expect(status(engine)?.question).toEqual({
      label: "other-repo",
      call: "call-7",
      starting: false,
      phone: false,
    });

    answers(engine, { outcome: "placing", call: "call-8" });
    const asked = await $.ui.mount({ ...BAND, surface });
    await asked.press({ key: "confirm" });
    await asked.unmount();
    const yes = places(engine).at(-1);
    expect(yes?.command.args).toEqual({ sessionId: HERE, replacing: "call-7" });
    expect(status(engine)?.question).toBeNull();
  });

  // Brief: when the other call is on the phone, the question says so.
  test(`the question says when the call it would hang up is on the phone (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(
      on,
      HERE,
      liveState(ELSEWHERE, { call: { phase: "live", media: "phone", placement: null } }),
    );
    await $.session.start(start);
    await clock.settle();
    answers(engine, {
      outcome: "busy",
      call: "call-7",
      starting: false,
      media: "phone",
      session: { label: "other-repo" },
    });
    const phone = await voxVoice($);
    expect(phone).toBe(
      "Hang up the phone call in other-repo and call from here? Answer on the band above the prompt.",
    );
    expect(status(engine)?.question).toEqual({
      label: "other-repo",
      call: "call-7",
      starting: false,
      phone: true,
    });

    answers(engine, {
      outcome: "busy",
      call: "call-7",
      starting: false,
      media: "laptop",
      session: { label: "other-repo" },
    });
    const laptop = await voxVoice($);
    expect(laptop).toBe(
      "Hang up the call in other-repo and call from here? Answer on the band above the prompt.",
    );
    expect(laptop).not.toBe(phone);
  });

  test(`No leaves the other call alone and sends nothing (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(ELSEWHERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, {
      outcome: "busy",
      call: "call-7",
      starting: true,
      media: null,
      session: { label: "other-repo" },
    });
    const text = await voxVoice($);
    expect(text).toBe(
      "A call is starting in other-repo. Hang it up and call from here? Answer on the band above the prompt.",
    );
    const ui = await $.ui.mount({ ...BAND, surface });
    await ui.press({ key: "cancel" });
    await ui.unmount();
    expect(status(engine)?.question).toBeNull();
    expect(engine.bridge.commands().length).toBe(1);
  });

  test(`a question about a call that has since ended goes away (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, liveState(ELSEWHERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, {
      outcome: "busy",
      call: "call-7",
      starting: false,
      media: "laptop",
      session: { label: "other-repo" },
    });
    await voxVoice($);
    expect(status(engine)?.question).not.toBeNull();
    engine.bridge.change({ call: idleState(ELSEWHERE).call });
    await clock.advance(5000);
    expect(status(engine)?.question).toBeNull();
  });

  test(`with no Agent Vox running, Call starts it bound to this session, then places the call (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = (argv) => {
      if (argv[0] === "bash") engine.bridge.down = false;
      return { exitCode: 0 };
    };
    await $.session.start(start);
    await clock.settle();
    const text = await voxVoice($);

    const [started, opened] = engine.processes;
    expect(started?.[0]).toBe("bash");
    expect(started?.[1]).toMatch(/\/scripts\/start-bridge\.sh$/);
    expect(started?.slice(2)).toEqual([HERE, "/repo"]);
    // The band's own port, whatever VOX_PORT the session's environment holds.
    expect(engine.processEnvs[0]).toEqual({ VOX_PORT: "7331" });
    expect(places(engine).length).toBe(1);
    expect(opened).toEqual(["open", PAGE]);
    expect(text).toBe("Starting the call from this session.");
  });

  test(`with no Agent Vox running, pressing the band's Begin voice call starts it, places the call and opens the page (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = (argv) => {
      if (argv[0] === "bash") engine.bridge.down = false;
      return { exitCode: 0 };
    };
    await $.session.start(start);
    await clock.settle();
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ key: "call" }))?.props["label"]).toBe("📞 Begin voice call");
    await ui.press({ key: "call" });
    await clock.settle();

    expect(engine.processes[0]?.[0]).toBe("bash");
    expect(engine.processes[0]?.[1]).toMatch(/\/scripts\/start-bridge\.sh$/);
    expect(places(engine).length).toBe(1);
    expect(engine.processes[1]).toEqual(["open", PAGE]);
    await ui.unmount();
  });

  test(`when Agent Vox does not start, the band says why in the script's words and places nothing (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = () => ({
      exitCode: 1,
      stderr:
        "vox: cannot find Agent Vox. Install it (npm i -g agentvox) so `vox` is on PATH, or set VOX_BIN.\n",
    });
    await $.session.start(start);
    await clock.settle();
    const text = await voxVoice($);
    const reason =
      "Can't call: cannot find Agent Vox. Install it (npm i -g agentvox) so `vox` is on PATH, or set VOX_BIN.";
    expect(text).toBe(reason);
    expect(status(engine)?.callError).toBe(reason);
    expect(places(engine)).toEqual([]);
    const ui = await $.ui.mount({ ...BAND, surface });
    // A warning glyph at rest; the reason on hover and in the help.
    expect((await ui.find({ type: "Text", text: /Can't call:/ }))?.props["color"]).toBe("red");
    expect((await ui.find({ type: "Text", text: /Can't call:/ }))?.text).toBe(reason);
    expect(await ui.find({ key: "call" })).toBeDefined();
    await ui.unmount();
  });

  test(`when session listing is unavailable, the band shows the start failure (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = () => ({
      exitCode: 1,
      stderr:
        "vox: Agent Vox did not start. Could not list Claude Code sessions here. Session listing may be turned off in this environment. See /tmp/server.log.\nLast log lines:\n",
    });
    await $.session.start(start);
    await clock.settle();
    const text = await voxVoice($);
    const reason =
      "Can't call: Agent Vox did not start. Could not list Claude Code sessions here. Session listing may be turned off in this environment. See /tmp/server.log.";
    expect(text).toBe(reason);
    expect(status(engine)?.callError).toBe(reason);
    expect(places(engine)).toEqual([]);
    const ui = await $.ui.mount({ ...BAND, surface });
    // A warning glyph at rest; the reason on hover and in the help.
    expect((await ui.find({ type: "Text", text: /Can't call:/ }))?.props["color"]).toBe("red");
    expect((await ui.find({ type: "Text", text: /Can't call:/ }))?.text).toBe(reason);
    expect(await ui.find({ key: "call" })).toBeDefined();
    await ui.unmount();
  });

  // The band always starts the bridge on its own port, so it cannot hand the script an invalid
  // VOX_PORT. This only checks that a refusal the script prints is relayed ("vox: " stripped,
  // "Can't call: " added); the script's own refusal is tested in start-bridge.spec.ts and
  // packages/server/test/cli/vox-port.test.ts.
  test(`the band relays a start-script refusal of VOX_PORT in the script's words and places nothing (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = () => ({
      exitCode: 2,
      stderr:
        "vox: VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331.\n",
    });
    await $.session.start(start);
    await clock.settle();
    const text = await voxVoice($);
    expect(text).toBe(
      "Can't call: VOX_PORT has characters other than digits. Use a whole number from 1 to 65535, or unset it to use 7331.",
    );
    expect(places(engine)).toEqual([]);
  });

  test(`a refused call.place shows the bridge's actionable reason on the band (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    const message = "Can't call: OPENAI_API_KEY isn't set in ~/.agentvox/.env or your shell. Add it, then press Call again.";
    engine.bridge.respond = (posted) => ({
      type: "rejected",
      commandId: posted.command.id,
      reason: "unavailable",
      message,
    });
    expect(await voxVoice($)).toBe(message);
    expect(status(engine)?.callError).toBe(message);
    expect(engine.processes).toEqual([]);
  });

  // Regression: a missing .env setting left the band with no Call and told the person to restart
  // Agent Vox, which nothing on the band can do. The bridge reads .env again on call.place.
  test(`with a .env setting missing, Call is still offered and a press asks the bridge to place the call (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, {
      ...idleState(HERE),
      features: { remoteLinks: true, voice: { missing: ["OPENAI_API_KEY"] } },
    });
    await $.session.start(start);
    await clock.settle();
    answers(engine, { outcome: "placing", call: "call-1" }, true);
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ type: "Text", text: /Can't call:/ }))?.text).toBe(
      "Can't call: OPENAI_API_KEY isn't set in ~/.agentvox/.env or your shell. Add it, then press Call again.",
    );
    await ui.press({ key: "call" });
    await ui.unmount();
    expect(places(engine).map((posted) => posted.command.args)).toEqual([{ sessionId: HERE }]);
    expect(status(engine)?.callError).toBeNull();
  });

  test(`an answer the band cannot read is never acted on (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    answers(engine, { outcome: "moved" });
    const text = await voxVoice($);
    expect(text).toMatch(/^Can't call: /);
    expect(engine.bridge.commands().map((c) => c.command.name)).toEqual(["call.place"]);
    expect(engine.processes).toEqual([]);
  });

  test(`a press clears the last press's error (${surface})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    engine.bridge.respond = (posted) => ({
      type: "rejected",
      commandId: posted.command.id,
      reason: "not-allowed-now",
      message: "No session sess-here.",
    });
    await voxVoice($);
    expect(status(engine)?.callError).toBe("Can't call: No session sess-here.");
    answers(engine, { outcome: "placing", call: "call-1" });
    await voxVoice($);
    expect(status(engine)?.callError).toBeNull();
  });
}

test("the session reports its inbox privately before /agentvox:vox places a call", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.env["CLAUDE_CODE_MESSAGING_SOCKET"] = "/tmp/cc-socks/123.sock";
  engine.env["CLAUDE_CODE_MESSAGING_TOKEN"] = "fake-session-token";
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await voxVoice($);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/session-report" && (hit.body as { sessionId?: string; socketPath?: string; token?: string }).sessionId === HERE && (hit.body as { socketPath?: string }).socketPath === "/tmp/cc-socks/123.sock" && (hit.body as { token?: string }).token === "fake-session-token")).toBe(true);
  expect(engine.processes.some((args) => args.includes("agents"))).toBe(false);
});

test("a missing session socket fails plainly instead of calling another session", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  delete engine.env["CLAUDE_CODE_MESSAGING_SOCKET"];
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await voxVoice($)).toMatch(/session.*inbox/i);
  expect(places(engine)).toHaveLength(0);
});

test("the Call button reports its inbox privately before placing the call", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  await ui.press({ key: "call" });
  await ui.unmount();
  const reportIndex = engine.bridge.hits.findIndex((hit) => hit.path === "/api/session-report");
  const callIndex = engine.bridge.hits.findIndex((hit) => hit.path === "/api/surface/commands");
  expect(reportIndex).toBeGreaterThanOrEqual(0);
  expect(callIndex).toBeGreaterThan(reportIndex);
  expect(engine.processes.some((args) => args.includes("agents"))).toBe(false);
});

test("a missing session token fails plainly instead of placing a call", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  delete engine.env["CLAUDE_CODE_MESSAGING_TOKEN"];
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await voxVoice($)).toMatch(/session.*inbox/i);
  expect(places(engine)).toHaveLength(0);
});


test("Call continues without a report when inbox ownership checking is unsupported", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.bridge.reportStatus = 501;
  delete engine.env["CLAUDE_CODE_MESSAGING_SOCKET"];
  delete engine.env["CLAUDE_CODE_MESSAGING_TOKEN"];
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  answers(engine, { outcome: "placing", call: "call-1" });
  expect(await voxVoice($)).toMatch(/Starting the call from this session/);
  expect(places(engine)).toHaveLength(1);
});

test("Call refuses when inbox ownership checking fails", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.bridge.reportStatus = 400;
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await voxVoice($)).toMatch(/can't verify/i);
  expect(places(engine)).toHaveLength(0);
});


test("a new module load continues the stored socket counter", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  const key = "report-seq:/tmp/cc-socks/123.sock";
  engine.persistent.set(key, { seq: 41, updatedAt: 1_699_999_999_000 });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  await voxVoice($);
  const reports = engine.bridge.hits.filter((hit) => hit.path === "/api/session-report");
  expect(reports.length).toBeGreaterThan(0);
  expect((reports[0]?.body as { sequence?: number }).sequence).toBeGreaterThan(41);
  expect((engine.persistent.get(key) as { seq: number }).seq).toBeGreaterThan(41);
});

test("a store failure refuses Call instead of sending an unordered report", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.storeFails = true;
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await voxVoice($)).toMatch(/can't verify/i);
  expect(places(engine)).toHaveLength(0);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/session-report")).toBe(false);
});

test("a counter write failure refuses Call without reporting", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.storeWriteFails = true;
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(await voxVoice($)).toMatch(/can't verify/i);
  expect(places(engine)).toHaveLength(0);
  expect(engine.bridge.hits.some((hit) => hit.path === "/api/session-report")).toBe(false);
});

test("module load prunes old missing sockets but keeps recent and current counters", async ($, on) => {
  const now = 1_700_000_000_000;
  const clock = mock.clock(on, { now });
  const engine = standIn(on, HERE, idleState(null));
  const current = "report-seq:/tmp/cc-socks/123.sock";
  const old = "report-seq:/tmp/cc-socks/456.sock";
  const recent = "report-seq:/tmp/cc-socks/789.sock";
  const live = "report-seq:/tmp/cc-socks/987.sock";
  engine.existingPaths.add("/tmp/cc-socks/987.sock");
  engine.persistent.set(live, { seq: 10, updatedAt: now - 90_000_000 });
  engine.persistent.set(current, { seq: 7, updatedAt: now - 90_000_000 });
  engine.persistent.set(old, { seq: 8, updatedAt: now - 90_000_000 });
  engine.persistent.set(recent, { seq: 9, updatedAt: now - 1_000 });
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await clock.settle();
  expect(engine.persistent.has(current)).toBe(true);
  expect(engine.persistent.has(old)).toBe(false);
  expect(engine.persistent.has(recent)).toBe(true);
  expect(engine.persistent.has(live)).toBe(true);
  await voxVoice($);
  expect((engine.persistent.get(current) as { seq: number }).seq).toBeGreaterThan(7);
});
