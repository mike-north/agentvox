/**
 * The `ready` client both agent surfaces share (`ready-command.ts`): how it words each bridge
 * answer and each way the bridge could not be asked, and when it opens the page. Expected text is
 * written by hand from the module's wording; outcomes from `readyResultSchema`.
 *
 * @see ../../../docs/superpowers/specs/2026-12-09-ready-call.md
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseReadyArgs, readyCall, ReadyUsageError } from "../src/ready-command.js";
import type { StopOutcome } from "../src/stop-command.js";

/** A fetch that answers every request with `status` and `body`. */
function answering(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** A fetch that fails the way Node's does when the socket refuses, with `code` as the cause. */
function failing(code: string): typeof fetch {
  return () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
}

/** What `vox stop` reports when the bridge agreed and is gone. */
const STOPPED: StopOutcome = { code: 0, stdout: "Agent Vox on port 4321 stopped.\n", stderr: "" };

/** What `vox stop` reports when the bridge refused because a call is up. */
const REFUSED: StopOutcome = { code: 1, stdout: "", stderr: "vox: a call is up in proj; nothing stopped.\n" };

function run(fetchImpl: typeof fetch, stopOutcome: StopOutcome = REFUSED) {
  const opened: string[] = [];
  const start = vi.fn(() => Promise.resolve(null));
  const stop = vi.fn(() => Promise.resolve(stopOutcome));
  return { opened, start, stop, result: readyCall(4321, "s-1", { ...BASE, fetch: fetchImpl, start, stop, open: (url) => { opened.push(url); return true; } }) };
}

/** A bridge that is replaced on stop: `before` answers until then, and `after` once restarted. */
function restartable(before: (path: string) => Response, after: (path: string) => Response) {
  let restarted = false;
  const fetchImpl: typeof fetch = (input) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
    return Promise.resolve((restarted ? after : before)(path));
  };
  return { fetchImpl, restart: () => { restarted = true; } };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const READY_HERE = { outcome: "ready", session: { label: "proj" }, pageRaised: true };

/** Deps every case shares: this vox's version, startable settings and an uncontended lock. */
const BASE = {
  version: "0.7.0",
  startRefusal: () => null,
  exclusive: <T>(work: () => Promise<T>) => work(),
} as const;

describe("readyCall", () => {
  it("does not open a page that the bridge already brought to the front", async () => {
    const { opened, result } = run(answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: true }));
    expect(await result).toEqual({ ok: true, text: "Ready: Agent Vox is set to talk to this session (proj). The Agent Vox page is in front. No call has started; tell the user to press Call there when they want to talk." });
    expect(opened).toEqual([]);
  });

  it("asks the browser to open the page otherwise, and gives its address in case it did not", async () => {
    const { opened, result } = run(answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: false }));
    expect((await result).text).toContain("if it did not appear, the user can open http://127.0.0.1:4321/");
    expect(opened).toEqual(["http://127.0.0.1:4321/"]);
  });

  it("bug: says the page could not be opened, with its address, when the opener was refused", async () => {
    const outcome = await readyCall(4321, "s-1", {
      ...BASE, fetch: answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: false }), start: vi.fn(), stop: vi.fn(), open: () => false,
    });
    expect(outcome).toEqual({
      ok: true,
      text: "Ready: Agent Vox is set to talk to this session (proj). The Agent Vox page could not be opened from here; the user needs to open http://127.0.0.1:4321/ in a browser on this machine. No call has started; tell the user to press Call there when they want to talk.",
    });
  });

  it("never opens a page for a call already here, which a fresh tab could start", async () => {
    const { opened, result } = run(answering(200, { outcome: "here", session: { label: "proj" }, pageRaised: false }));
    expect(await result).toEqual({ ok: true, text: "A call is already up or starting in this session; nothing changed." });
    expect(opened).toEqual([]);
  });

  it("distinguishes an older bridge it could not restart, giving the bridge's own reason", async () => {
    const { result, start } = run(answering(404, { error: "not found" }));
    expect(await result).toEqual({
      ok: false,
      text: "Not readied: the running Agent Vox is older than this vox and has no ready, and it could not be restarted: a call is up in proj; nothing stopped.",
    });
    expect(start).not.toHaveBeenCalled();
  });

  // Regression: an agent told the user to run vox stop and vox start when the bridge had no ready.
  it("restarts an idle bridge too old to have ready, then gets the call ready on the new one", async () => {
    const bridge = restartable(() => json(404, { error: "not found" }), (path) => path === "/api/health" ? json(200, { version: "0.7.0" }) : json(200, READY_HERE));
    const opened: string[] = [];
    const stop = vi.fn(() => { bridge.restart(); return Promise.resolve(STOPPED); });
    const start = vi.fn(() => Promise.resolve(null));
    const outcome = await readyCall(4321, "s-1", { ...BASE, fetch: bridge.fetchImpl, start, stop, open: (url) => { opened.push(url); return true; } });
    expect(outcome).toEqual({
      ok: true,
      text: "Restarted Agent Vox (it was an older version; this vox is 0.7.0). Ready: Agent Vox is set to talk to this session (proj). The Agent Vox page is in front. No call has started; tell the user to press Call there when they want to talk.",
    });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("restarts an idle bridge whose health reports an older version before asking it", async () => {
    const asked: string[] = [];
    const bridge = restartable(
      (path) => { asked.push(`old ${path}`); return path === "/api/health" ? json(200, { version: "0.6.2" }) : json(200, READY_HERE); },
      (path) => { asked.push(`new ${path}`); return json(200, READY_HERE); },
    );
    const stop = vi.fn(() => { bridge.restart(); return Promise.resolve(STOPPED); });
    const outcome = await readyCall(4321, "s-1", { ...BASE, fetch: bridge.fetchImpl, start: vi.fn(() => Promise.resolve(null)), stop, open: vi.fn(() => true) });
    expect(outcome.text).toMatch(/^Restarted Agent Vox \(it was version 0\.6\.2; this vox is 0\.7\.0\)\. Ready: /);
    // The second look is the re-check under the restart lock.
    expect(asked).toEqual(["old /api/health", "old /api/health", "new /api/tools/ready"]);
  });

  it("never stops an older bridge that this vox could not replace for want of voice settings", async () => {
    const stop = vi.fn(() => Promise.resolve(STOPPED));
    const outcome = await readyCall(4321, "s-1", {
      ...BASE, fetch: answering(404, { error: "not found" }), start: vi.fn(), stop, open: vi.fn(() => true),
      startRefusal: () => "Set OPENAI_API_KEY in ~/.agentvox/.env or your shell, then try again.",
    });
    expect(outcome).toEqual({
      ok: false,
      text: "Not readied: the running Agent Vox is older than this vox and has no ready, and it could not be restarted: this vox could not start a replacement, so it was left running. Set OPENAI_API_KEY in ~/.agentvox/.env or your shell, then try again.",
    });
    expect(stop).not.toHaveBeenCalled();
  });

  it("still starts the replacement when the caller cancels after the older bridge stopped", async () => {
    const controller = new AbortController();
    const bridge = restartable(() => json(404, { error: "not found" }), () => json(200, READY_HERE));
    const startSignals: AbortSignal[] = [];
    const start = vi.fn((startup: AbortSignal) => { startSignals.push(startup); return Promise.resolve(null); });
    const stop = vi.fn(() => { bridge.restart(); controller.abort(); return Promise.resolve(STOPPED); });
    const outcome = await readyCall(4321, "s-1", { ...BASE, fetch: bridge.fetchImpl, start, stop, open: vi.fn(() => true) }, controller.signal);
    expect(start).toHaveBeenCalledTimes(1);
    expect(startSignals[0]?.aborted).toBe(false);
    expect(outcome).toEqual({ ok: false, text: "Not readied: the request was cancelled. The older Agent Vox was already stopped and a new one is starting." });
  });

  it("says it stopped the older bridge when the replacement then failed to start", async () => {
    let stopped = false;
    const fetchImpl: typeof fetch = () => stopped
      ? Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }))
      : Promise.resolve(json(404, { error: "not found" }));
    const stop = vi.fn(() => { stopped = true; return Promise.resolve(STOPPED); });
    const start = vi.fn(() => Promise.resolve("Agent Vox did not start on port 4321. Run vox doctor to check the bridge."));
    const outcome = await readyCall(4321, "s-1", { ...BASE, fetch: fetchImpl, start, stop, open: vi.fn(() => true) });
    expect(outcome).toEqual({
      ok: false,
      text: "Not readied: stopped the older Agent Vox (an older version) but could not start this one: Agent Vox did not start on port 4321. Run vox doctor to check the bridge.",
    });
  });

  it("re-checks under the restart lock and leaves a bridge another ready already replaced", async () => {
    let version = "0.6.2";
    const fetchImpl: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(url.endsWith("/api/health") ? json(200, { version }) : json(200, READY_HERE));
    };
    const stop = vi.fn(() => Promise.resolve(STOPPED));
    // While this caller waited for the lock, another one replaced the bridge with the current version.
    const exclusive = <T>(work: () => Promise<T>): Promise<T> => { version = "0.7.0"; return work(); };
    const outcome = await readyCall(4321, "s-1", { ...BASE, exclusive, fetch: fetchImpl, start: vi.fn(), stop, open: vi.fn(() => true) });
    expect(outcome.text).toMatch(/^Ready: /);
    expect(stop).not.toHaveBeenCalled();
  });

  it("asks an older bridge with ready as it is when it refuses to stop for a call", async () => {
    const { result, start, stop } = run((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(url.endsWith("/api/health")
        ? json(200, { version: "0.6.2" })
        : json(200, { outcome: "busy", starting: false, session: { label: "proj" } }));
    });
    expect(await result).toEqual({ ok: false, text: "Not readied: a call is up in proj. Nothing changed. The user can hang that call up first and then ask again." });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it.each(["0.7.0", "0.8.1", "unknown"])("leaves a bridge reporting %s running", async (version) => {
    const { result, stop } = run((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(url.endsWith("/api/health") ? json(200, { version }) : json(200, READY_HERE));
    }, STOPPED);
    expect((await result).text).toMatch(/^Ready: /);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["EACCES", "EPERM"])("points %s socket refusals to the optional exact-command sandbox setup", async (code) => {
    const { result, start } = run(failing(code));
    const link = "https://github.com/mike-north/agentvox/blob/main/docs/configuration.md#ready-with-the-sandbox-on";
    expect((await result).text).toContain(link);
    expect(start).not.toHaveBeenCalled();
    const config = readFileSync(new URL("../../../docs/configuration.md", import.meta.url), "utf8");
    expect(config).toMatch(/### Ready with the sandbox on[\s\S]*?"excludedCommands": \["vox ready"\][\s\S]*?"allow": \["Bash\(vox ready:\*\)"\]/);
    const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
    expect(readme).toContain("docs/configuration.md#ready-with-the-sandbox-on");
  });

  it("discards a successful reply that arrives after cancellation without opening the page", async () => {
    const controller = new AbortController();
    const fetchImpl: typeof fetch = async () => {
      const response = await answering(200, { outcome: "ready", session: { label: "proj" }, pageRaised: false })("http://localhost:4321");
      const json = response.json.bind(response);
      vi.spyOn(response, "json").mockImplementation(() => {
        controller.abort();
        return json();
      });
      return response;
    };
    const opened: string[] = [];
    const outcome = await readyCall(4321, "s-1", { ...BASE, fetch: fetchImpl, start: vi.fn(), stop: vi.fn(), open: (url) => { opened.push(url); return true; } }, controller.signal);
    expect(outcome).toEqual({ ok: false, text: "Not readied: the request was cancelled." });
    expect(opened).toEqual([]);
  });

  it("says a timed-out request changed nothing rather than that nothing is running", async () => {
    const { result } = run(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
    expect((await result).text).toContain("did not answer in time");
  });
});

describe("parseReadyArgs", () => {
  it("takes nothing but help", () => {
    expect(parseReadyArgs([])).toEqual({ help: false });
    expect(parseReadyArgs(["--help"])).toEqual({ help: true });
    expect(() => parseReadyArgs(["s-other"])).toThrow(ReadyUsageError);
  });
});
