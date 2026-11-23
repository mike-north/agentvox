/**
 * A phone link is minted only for an engine-attested direct user command. A voice
 * delivery or another program's message cannot hand out the call's invitation.
 * The engine host is replaced by the same bridge fake as the band's call tests.
 *
 * @see ../../../packages/contracts/src/surface-commands.ts
 */
import { expect, mock, test } from "claude-code/testing";
import { idleState, standIn } from "./testing/fake-bridge";

const HERE = "link-command-session";
const SYNTHETIC_LINK = "https://example.invalid/#synthetic-phone-link";
const REFUSAL = "This command needs you to type /agentvox:link directly in this session.";
const start = { cwd: "/repo", surface: "terminal", isInteractive: true } as const;
type TestApi = Parameters<Parameters<typeof test>[1]>[0];

/** A host-origin event, rather than a plugin asking the host to run another command. */
async function run($: TestApi, origin: unknown): Promise<string | undefined> {
  const result = await $.command.run({
    command: "agentvox:link", args: "", origin,
    presentation: { isFullscreen: true, columns: 120 },
  } as never);
  return result.text;
}

for (const kind of ["composer", "bridge"] as const) {
  test(`a ${kind} command mints for this session through its named capability`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.respond = posted => ({
      type: "ack", commandId: posted.command.id, rev: 1,
      result: { id: "synthetic-invitation", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z" },
    });
    await $.session.start(start);
    await clock.advance(0);
    const text = await run($, { kind });
    expect(engine.bridge.commands().length).toBe(1);
    const sent = engine.bridge.commands()[0];
    expect(sent?.surface.role).toBe("control");
    expect(sent?.surface.host).toBe("claude-code");
    expect(sent?.command.name).toBe("remoteLink.mintForSession");
    expect(sent?.command.args).toEqual({ sessionId: HERE });
    expect(sent?.answer).not.toBe("poll");
    expect(text).toContain(SYNTHETIC_LINK);
    expect(text).toContain("this session's call");
    expect(text).toContain("works once");
    expect(text).toContain("about 15 minutes");
    expect(text).toContain("2026-11-14T11:15:00.000Z");
    expect(text).toContain("conversation history");
    expect(text).toContain("syncs to remote viewers");
    expect(text).toContain("visible to the model");
    expect(text).toContain("anyone with a copy");
    expect(text).toContain("take over the call");
    expect(engine.processes.filter(argv => ["open", "xdg-open", "osascript"].includes(argv[0]?.split("/").at(-1) ?? ""))).toEqual([]);
  });
}

const REFUSED = [
  { kind: "plugin", name: "other-plugin" },
  { kind: "plugin", name: "other-plugin", asUser: true },
  { kind: "sdk" }, { kind: "peer" }, { kind: "peer-send-message" },
  { kind: "projects-relay" }, { kind: "channel", server: "test-channel" },
  { kind: "coordinator" }, { kind: "observer" }, { kind: "observer-activity" },
  { kind: "scheduled-trigger" }, { kind: "task-notification" },
  { kind: "auto-continuation" }, { kind: "unclassified" },
  { kind: "slack-ping" }, { kind: "future-origin-kind" },
  undefined, null, "user",
] as const;

for (const origin of REFUSED) {
  test(`a non-user origin is refused without a mint (${JSON.stringify(origin)})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.advance(0);
    engine.bridge.down = true;
    expect(await run($, origin)).toBe(REFUSAL);
    expect(engine.processes).toEqual([]);
    expect(engine.bridge.commands()).toEqual([]);
  });
}


for (const [reason, message] of [
  ["failed", "Phone links need AWS credentials, and the bridge's have expired or are missing. Sign in to AWS again, then try the link."],
  ["unavailable", "Remote links are not configured."],
  ["not-allowed-now", "A phone already holds the call."],
  ["not-allowed-now", "Agent Vox is not connected to this session. Run /agentvox:vox here first."],
] as const) {
  test(`a mint refusal has a specific plain message (${reason}, ${message})`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.respond = posted => ({ type: "rejected", commandId: posted.command.id, reason, message });
    await $.session.start(start);
    await clock.advance(0);
    expect(await run($, { kind: "composer" })).toBe(`Can't make a phone link: ${message}`);
    expect(engine.bridge.commands().length).toBe(1);
  });
}

for (const kind of ["composer", "bridge"] as const) {
  test(`with no bridge, a ${kind} command starts it and mints without opening a laptop page`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    engine.bridge.down = true;
    engine.onProcess = argv => {
      if (argv[0] === "bash") engine.bridge.down = false;
      return { exitCode: 0 };
    };
    engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
      result: { id: "synthetic-invitation", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z" } });
    await $.session.start(start);
    await clock.settle();
    expect(await run($, { kind })).toContain(SYNTHETIC_LINK);
    expect(engine.processes.length).toBe(1);
    expect(engine.processes[0]?.[0]).toBe("bash");
    expect(engine.processes[0]?.[1]).toMatch(/\/scripts\/start-bridge\.sh$/);
    expect(engine.processes[0]?.slice(2)).toEqual([HERE, "/repo"]);
    expect(engine.bridge.commands().map(posted => posted.command.name)).toEqual(["remoteLink.mintForSession"]);
    expect(engine.processes.filter(argv => ["open", "xdg-open", "osascript"].includes(argv[0]?.split("/").at(-1) ?? ""))).toEqual([]);
  });
}

test("a failed bridge start returns its plain reason and opens no page", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.bridge.down = true;
  engine.onProcess = () => ({ exitCode: 1, stderr: "vox: Agent Vox could not start; check its settings.\n" });
  await $.session.start(start);
  await clock.settle();
  expect(await run($, { kind: "composer" })).toBe("Can't make a phone link: Agent Vox could not start; check its settings.");
  expect(engine.bridge.commands()).toEqual([]);
  expect(engine.processes.length).toBe(1);
  expect(engine.processes.filter(argv => ["open", "xdg-open", "osascript"].includes(argv[0]?.split("/").at(-1) ?? ""))).toEqual([]);
});

test("an invalid mint answer never prints a partial invitation", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
    result: { id: "bad-result", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z", extra: true } });
  await $.session.start(start);
  await clock.advance(0);
  expect(await run($, { kind: "composer" })).toBe("Can't make a phone link: Agent Vox returned an invalid answer.");
});


test("a private bridge can mint a phone link when its laptop page port is unavailable", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, { ...idleState(HERE), tcp: "port-in-use" });
  engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
    result: { id: "synthetic-invitation", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z" } });
  await $.session.start(start);
  await clock.settle();
  expect(await run($, { kind: "composer" })).toContain(SYNTHETIC_LINK);
  expect(engine.bridge.commands().map(posted => posted.command.name)).toEqual(["remoteLink.mintForSession"]);
  expect(engine.processes).toEqual([]);
});


test("the phone-link command reports its current inbox before requesting a mint", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
    result: { id: "synthetic-invitation", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z" } });
  await $.session.start(start);
  await clock.settle();
  engine.bridge.hits.splice(0);
  expect(await run($, { kind: "composer" })).toContain(SYNTHETIC_LINK);
  const reportIndex = engine.bridge.hits.findIndex(hit => hit.path === "/api/session-report");
  const mintIndex = engine.bridge.hits.findIndex(hit => hit.path === "/api/surface/commands");
  expect(reportIndex).toBeGreaterThanOrEqual(0);
  expect(mintIndex).toBeGreaterThan(reportIndex);
});

test("a failed fresh inbox report refuses the phone link before minting", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.bridge.respond = posted => ({ type: "ack", commandId: posted.command.id, rev: 1,
    result: { id: "synthetic-invitation", link: SYNTHETIC_LINK, expiresAt: "2026-11-14T11:15:00.000Z" } });
  await $.session.start(start);
  await clock.settle();
  engine.bridge.reportStatus = 400;
  expect(await run($, { kind: "composer" })).toBe("Can't make a phone link: Can't verify this session's inbox. Check that the session is still running.");
  expect(engine.bridge.commands()).toEqual([]);
});

// A retired namespaced command must never retain mint authority after an identity change.
for (const kind of ["composer", "bridge"] as const) {
  test(`the retired link matcher cannot mint even from ${kind}`, async ($, on) => {
    const clock = mock.clock(on, { now: 1_700_000_000_000 });
    const engine = standIn(on, HERE, idleState(HERE));
    await $.session.start(start);
    await clock.settle();
    await $.command.run({ command: "vox:link", args: "", origin: { kind },
      presentation: { isFullscreen: true, columns: 120 } } as never);
    expect(engine.bridge.commands()).toEqual([]);
    expect(engine.processes).toEqual([]);
  });
}
