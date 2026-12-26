/**
 * `doctor`'s listeners line: the report names the TCP port it reached and what answers on the
 * private socket `~/.agentvox/run/<port>.sock`, judged by whether the socket's health names the
 * snapshot's run. Both agent surfaces share the one inspector, so the line is tested through it,
 * with the socket's answer injected for each case; the surfaces' parity over a real bridge on both
 * listeners is `doctor-parity.test.ts`.
 *
 * Wording is written by hand from what each case means for the user; the socket's path is shown
 * under `~`, since it lives in the user's home.
 *
 * @see ../../../../docs/superpowers/specs/2026-11-09-local-trust.md ("Delivery" stage 2: doctor reports both listeners)
 */
import { describe, expect, it } from "vitest";
import { inspectBridge, listenersLine, type SocketInspection } from "../../src/doctor-command.js";
import { readPackageVersion } from "../../src/package-version.js";
import type { SocketAnswer } from "../../src/socket-http.js";
import { privateHome } from "../support/private-home.js";

const PORT = 7483;
const RUN = "r_abc123";
const TCP = `TCP 127.0.0.1:${String(PORT)}`;
const SOCKET = `~/.agentvox/run/${String(PORT)}.sock`;

const IDLE = {
  tcp: "listening",
  call: { phase: "idle", media: null, placement: null },
  muted: false,
  session: null,
  agent: { requests: [], lastEnded: null },
  permission: null,
  features: { remoteLinks: false, voice: { missing: [] } },
};

/** A bridge on TCP that answers health and the snapshot, both naming {@link RUN}. */
const tcpBridge: typeof fetch = (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const body = url.endsWith("/api/health")
    ? { ok: true, version: readPackageVersion(), run: RUN }
    : { run: RUN, rev: 3, state: IDLE, answers: [] };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
};

/** No bridge on TCP: the connection fails as Node's fetch reports it. */
const noTcp: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));

const health = (run: string): SocketAnswer => ({ kind: "answered", status: 200, body: { ok: true, version: "0.4.0", run } });

/** Runs the inspector with the socket answering `answer`, recording the path it probed. */
async function inspect(answer: SocketAnswer, fetchImpl: typeof fetch = tcpBridge, platform: NodeJS.Platform = "darwin") {
  const probed: string[] = [];
  const home = privateHome();
  const inspection: SocketInspection = {
    platform,
    probeSocket: (path) => {
      probed.push(path);
      return Promise.resolve(answer);
    },
  };
  const outcome = await inspectBridge(PORT, fetchImpl, { cwd: home, home }, { PATH: "/usr/bin:/bin" }, undefined, inspection);
  return { outcome, probed, home };
}

describe("the listeners line", () => {
  it("reports that Windows is unsupported even when no bridge is reachable", async () => {
    const { outcome, probed } = await inspect({ kind: "absent" }, noTcp, "win32");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toContain("Windows is unsupported");
    expect(probed).toEqual([]);
  });
  it("names both listeners when the socket answers with the snapshot's run", async () => {
    const { outcome } = await inspect(health(RUN));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const lines = outcome.report.split("\n");
    expect(lines[0]).toBe(`Agent Vox bridge on port ${String(PORT)}`);
    expect(lines[1]).toBe(`Listeners: ${TCP} and the private socket ${SOCKET}`);
  });

  it("probes the socket named after the port under the home it was given", async () => {
    const { probed, home } = await inspect(health(RUN));
    expect(probed).toEqual([`${home}/.agentvox/run/${String(PORT)}.sock`]);
  });

  it.each<[string, SocketAnswer, string]>([
    ["another run answers", health("r_ffffff"), `Listeners: ${TCP}; a different Agent Vox (run r_ffffff) answers on ${SOCKET}`],
    [
      "something not Agent Vox answers",
      { kind: "answered", status: 404, body: null },
      `Listeners: ${TCP}; something that is not Agent Vox answers on ${SOCKET} (HTTP 404)`,
    ],
    [
      "a health answer without a run",
      { kind: "answered", status: 200, body: { ok: true, version: "0.4.0" } },
      `Listeners: ${TCP}; something that is not Agent Vox answers on ${SOCKET} (HTTP 200)`,
    ],
    ["nothing is at the path", { kind: "absent" }, `Listeners: ${TCP} only; there is no private socket at ${SOCKET} (bridges older than this vox have none)`],
    ["a stale socket", { kind: "refused" }, `Listeners: ${TCP} only; ${SOCKET} is a stale socket that nothing listens on`],
    ["the socket may not be reached", { kind: "denied" }, `Listeners: ${TCP}; this command is not allowed to reach ${SOCKET}`],
    [
      "the socket is not provably the user's",
      { kind: "untrusted", message: "~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run)." },
      `Listeners: ${TCP}; this command did not connect to ${SOCKET}: ~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).`,
    ],
    ["the socket does not answer", { kind: "timeout" }, `Listeners: ${TCP}; ${SOCKET} did not answer in time`],
    ["another failure", { kind: "failed", message: "boom" }, `Listeners: ${TCP}; ${SOCKET} could not be reached: boom`],
  ])("says so when %s", (_case, answer, expected) => {
    expect(listenersLine(PORT, RUN, answer, "listening")).toBe(expected);
  });

  it("says Windows is not supported, and probes nothing, on Windows", async () => {
    const { outcome, probed } = await inspect(health(RUN), tcpBridge, "win32");
    expect(probed).toEqual([]);
    expect(outcome).toEqual({ ok: false, message: "Windows is unsupported by Agent Vox." });
  });
});

describe("when the snapshot cannot be reached", () => {
  it("keeps the not-running message, and notes a bridge that answers health on the socket", async () => {
    const { outcome } = await inspect(health(RUN), noTcp);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message.split("\n").slice(0, 2)).toEqual([
      `Agent Vox is not running on port ${String(PORT)}; start it with /agentvox:vox`,
      `Note: an Agent Vox bridge answers health on its private socket ${SOCKET}, but its snapshot could not be reached`,
    ]);
  });

  it("says what to fix when nothing was sent because the socket is not provably the user's", async () => {
    const advice = "~/.agentvox/run must belong to you and be private (chmod 700 ~/.agentvox/run).";
    const { outcome } = await inspect({ kind: "untrusted", message: advice }, noTcp);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message.split("\n").slice(0, 2)).toEqual([
      `Agent Vox is not running on port ${String(PORT)}; start it with /agentvox:vox`,
      `Note: nothing was sent to ${SOCKET}: ${advice}`,
    ]);
  });

  it("adds nothing when the socket is absent too, so the message is unchanged", async () => {
    const { outcome } = await inspect({ kind: "absent" }, noTcp);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.message).toBe(`Agent Vox is not running on port ${String(PORT)}; start it with /agentvox:vox`);
  });
});
