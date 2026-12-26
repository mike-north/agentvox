/**
 * The band in a session that refuses a hooks module's network traffic. Claude Code started with
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` refuses every `$.http.fetch`, loopback included,
 * with the reason "nonessential network traffic is disabled for this session". Expected behavior:
 *
 * | Situation                                          | Result                                         |
 * | -------------------------------------------------- | ---------------------------------------------- |
 * | Fetch refused for nonessential traffic, bridge up  | Every bridge request is made by `curl` instead |
 * | After the first such refusal                       | Later requests go to `curl` without a fetch    |
 * | Fetch refused for any other reason                 | No `curl`; the band treats the bridge as gone  |
 * | Fetch refused and `curl` cannot run (no processes) | The band treats the bridge as gone             |
 * | Fetch refused and the bridge is down               | The band treats the bridge as gone             |
 * | Fetch allowed                                      | No `curl` is ever run                          |
 *
 * Whichever way a request goes, it is made only to a socket that the plugin's check finds private to
 * the user. A passing check is reused between polls, never for the report of the session's inbox.
 *
 * @see ./bridge-http.ts
 */
import { expect, mock, test } from "claude-code/testing";

import type { VoiceStatus } from "../types";
import { idleState, standIn, type Engine } from "./testing/fake-bridge";

const HERE = "sess-here";
const NONESSENTIAL = "nonessential network traffic is disabled for this session";
const START = { cwd: "/repo", surface: "terminal", isInteractive: true } as const;

test("polls the bridge through the user's private socket", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.env["HOME"] = "/tmp/vox-engine-home";
  await $.session.start(START);
  await clock.advance(5000);
  expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(1);
  expect(new Set(engine.fetchSocketPaths)).toEqual(new Set(["/tmp/vox-engine-home/.agentvox/run/7331.sock"]));
  expect(engine.fetchUrls.every((url) => new URL(url).port === "0")).toBe(true);
});

function status(engine: Engine): VoiceStatus | null {
  return engine.stored("status") as VoiceStatus | null;
}

function via(engine: Engine): string[] {
  return engine.bridge.hits.map((hit) => hit.via);
}

/** Runs `/agentvox:vox` as the person types it; resolves the line it printed. */
async function voxVoice($: Parameters<Parameters<typeof test>[1]>[0]): Promise<string | undefined> {
  const { text } = await $.command.run({ command: "agentvox:vox", args: "", origin: { kind: "composer" }, presentation: "full" } as never);
  return text;
}

test("with nonessential traffic refused, the band polls the bridge with curl and sees it", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = NONESSENTIAL;
  await $.session.start(START);
  await clock.advance(5000);

  expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(1);
  expect(new Set(via(engine))).toEqual(new Set(["curl"]));
  expect(status(engine)?.reachable).toBe(true);
});

test("after the first refusal, later requests go straight to curl", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = NONESSENTIAL;
  await $.session.start(START);
  for (let second = 0; second < 15; second += 1) await clock.advance(1000);

  expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(3);
  expect(engine.refusedFetches).toBe(1);
});

test("with nonessential traffic refused, /agentvox:vox places the call through curl", async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = NONESSENTIAL;
  await $.session.start(START);

  const line = await voxVoice($);

  const places = engine.bridge.hits.filter(
    (hit) => hit.path === "/api/surface/commands" && (hit.body as { command: { name: string } }).command.name === "call.place",
  );
  expect(places.map((hit) => [hit.via, hit.method])).toEqual([["curl", "POST"]]);
  expect((places[0]?.body as { command: { args: unknown } }).command.args).toEqual({ sessionId: HERE });
  expect(line).toMatch(/^Starting the call from this session/);
  expect(line).not.toMatch(/didn't answer/);
});

test("with nonessential traffic refused, spoken requests are claimed through curl", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  engine.fetchRefusal = NONESSENTIAL;
  const submitted: string[] = [];
  on("prompt.submit", (_, e) => {
    submitted.push(e.text);
    return { text: e.text };
  });
  engine.bridge.claims.push({ id: "d_1", text: "[agentvox · request d_1] hello" });
  await $.session.start(START);
  for (let second = 0; second < 3; second += 1) await clock.advance(1000);

  expect(submitted).toEqual(["[agentvox · request d_1] hello"]);
  const delivered = engine.bridge.hits.find((hit) => hit.path === "/api/requests/delivered");
  expect(delivered?.via).toBe("curl");
  expect(delivered?.body).toEqual({ sessionId: HERE, requestId: "d_1" });
});

test("a fetch refused for any other reason does not fall back to curl", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = "blocked by the organization's network policy";
  await $.session.start(START);
  await clock.advance(5000);

  expect(engine.bridge.hits).toEqual([]);
  expect(status(engine)?.reachable).toBe(false);
});

test("with nonessential traffic refused and no way to run curl, the bridge reads as gone", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = NONESSENTIAL;
  engine.curlMissing = true;
  await $.session.start(START);
  await clock.advance(5000);

  expect(engine.bridge.hits).toEqual([]);
  expect(status(engine)?.reachable).toBe(false);
});

test("with nonessential traffic refused and the bridge down, the bridge reads as gone", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = NONESSENTIAL;
  engine.bridge.down = true;
  await $.session.start(START);
  await clock.advance(5000);

  expect(new Set(via(engine))).toEqual(new Set(["curl"]));
  expect(status(engine)?.reachable).toBe(false);
});

test("when fetches are allowed, no curl is run", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  await $.session.start(START);
  for (let second = 0; second < 5; second += 1) await clock.advance(1000);
  await voxVoice($);

  expect(engine.bridge.hits.length).toBeGreaterThan(0);
  expect(new Set(via(engine))).toEqual(new Set(["fetch"]));
});

/** A reason that merely mentions the switch must not authorize the fallback. */
test("a different refusal containing the nonessential-traffic reason does not run curl", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.fetchRefusal = `${NONESSENTIAL}; another policy also refused it`;
  await $.session.start(START);
  await clock.advance(5000);

  expect(engine.bridge.hits).toEqual([]);
  expect(status(engine)?.reachable).toBe(false);
});

test("a socket someone else could have planted gets no request, and the bridge reads as gone", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(null));
  engine.socketPrivate = false;
  await $.session.start(START);
  await clock.advance(5000);

  expect(engine.socketChecks).toBeGreaterThanOrEqual(1);
  expect(engine.fetchUrls).toEqual([]);
  expect(engine.bridge.hits).toEqual([]);
  expect(status(engine)?.reachable).toBe(false);
});

test("polls share one check of the socket, and only an inbox report adds another", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  await $.session.start(START);
  for (let second = 0; second < 20; second += 1) await clock.advance(1000);

  const reports = engine.bridge.hits.filter((hit) => hit.path === "/api/session-report").length;
  expect(engine.bridge.polls().length).toBeGreaterThanOrEqual(10);
  expect(reports).toBeGreaterThanOrEqual(1);
  expect(engine.socketChecks).toBeLessThanOrEqual(1 + reports);
});

test("the inbox credential is withheld when the socket stops being private after a passing check", async ($, on) => {
  const clock = mock.clock(on, { now: 1_700_000_000_000 });
  const engine = standIn(on, HERE, idleState(HERE));
  await $.session.start(START);
  for (let second = 0; second < 3; second += 1) await clock.advance(1000);
  const reports = () => engine.bridge.hits.filter((hit) => hit.path === "/api/session-report").length;
  const before = reports();
  expect(before).toBeGreaterThanOrEqual(1);

  engine.socketPrivate = false;
  engine.bridge.restart("run-2", idleState(HERE));
  for (let second = 0; second < 5; second += 1) await clock.advance(1000);

  expect(reports()).toBe(before);
});
